// Runs untrusted programs as an unprivileged user with no network, resource limits,
// isolated IPC/PID namespaces, and fail-closed verification.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { removeTree } from './workspace.mjs';

export const AGENT_UID = 10001;
export const TESTER_UID = 10002;
const SAFE_PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
export const SHARED_DIRS = ['/tmp', '/var/tmp', '/dev/shm', '/dev/mqueue', '/run/lock'];

/**
 * Default per-process resource caps enforced via `prlimit` (soft == hard) inside the
 * sandbox container (4 GiB RAM / 2 vCPU Cloud Run Gen2 job).
 */
export const DEFAULT_RLIMITS = Object.freeze({
  nproc: 256,
  as: 3 * 1024 * 1024 * 1024, // 3 GiB virtual address space (Node 24 V8 reserves ~2 GiB)
  fsize: 256 * 1024 * 1024, // 256 MiB max single file size
  nofile: 1024,
  cpu: 900, // 900s CPU time per process
});

const RLIMIT_FLAGS = Object.freeze({
  nproc: '--nproc',
  as: '--as',
  fsize: '--fsize',
  nofile: '--nofile',
  cpu: '--cpu',
});

const PROC_LIMIT_LABELS = Object.freeze({
  'Max processes': 'nproc',
  'Max address space': 'as',
  'Max file size': 'fsize',
  'Max open files': 'nofile',
  'Max cpu time': 'cpu',
});

export const MQUEUE_ISOLATE_CMD =
  'if [ -d /dev/mqueue ]; then ' +
  'if ! mount -t mqueue -o nosuid,nodev,noexec mqueue /dev/mqueue 2>/dev/null; then ' +
  'if [ ! -r /proc/self/mountinfo ] || grep -q " /dev/mqueue " /proc/self/mountinfo; then ' +
  'umount -l /dev/mqueue || { echo "failed to isolate /dev/mqueue" >&2; exit 97; }; ' +
  'fi; fi; fi';

export class IsolationError extends Error {}

const isRootProcess = () => typeof process.getuid === 'function' && process.getuid() === 0;

/** Locates an executable on `pathEnv`, returning its full path or `null`. */
export function findExecutable(name, pathEnv = SAFE_PATH) {
  if (!name || name.includes('/')) return null;
  for (const dir of String(pathEnv ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Try next directory.
    }
  }
  return null;
}

/** Parses `/proc/self/limits` hard limits into a map of resource name -> number (or Infinity). */
export function parseProcLimits(text) {
  const hard = {};
  for (const line of String(text ?? '').split('\n')) {
    for (const [label, key] of Object.entries(PROC_LIMIT_LABELS)) {
      if (!line.startsWith(label)) continue;
      const parts = line.slice(label.length).trim().split(/\s+/);
      const rawHard = parts[1];
      if (rawHard === 'unlimited') hard[key] = Infinity;
      else if (rawHard && /^\d+$/.test(rawHard)) hard[key] = Number(rawHard);
    }
  }
  return hard;
}

export function readHardLimits(procLimitsPath = '/proc/self/limits') {
  try {
    return parseProcLimits(fs.readFileSync(procLimitsPath, 'utf8'));
  } catch {
    return null;
  }
}

/** Builds `--<resource>=<val>:<val>` arguments for `prlimit`, clamped to existing hard limits. */
export function buildPrlimitArgs(rlimits, hardLimits = null) {
  if (!rlimits || typeof rlimits !== 'object') return [];
  const args = [];
  for (const [key, flag] of Object.entries(RLIMIT_FLAGS)) {
    const raw = rlimits[key];
    if (raw === null || raw === undefined) continue;
    let value = Math.floor(Number(raw));
    if (!Number.isFinite(value) || value <= 0) continue;
    const hard = hardLimits?.[key];
    if (typeof hard === 'number' && Number.isFinite(hard) && hard > 0) {
      value = Math.min(value, hard);
    }
    args.push(`${flag}=${value}:${value}`);
  }
  return args;
}

/** Reads optional `EVAL_RLIMIT_*` overrides, falling back to `DEFAULT_RLIMITS`. */
export function readRlimitsFromEnv(env = process.env) {
  const parse = (name, fallback) => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
      throw new Error(`Invalid ${name}: expected a positive integer.`);
    }
    return value;
  };
  return {
    nproc: parse('EVAL_RLIMIT_NPROC', DEFAULT_RLIMITS.nproc),
    as: parse('EVAL_RLIMIT_AS_BYTES', DEFAULT_RLIMITS.as),
    fsize: parse('EVAL_RLIMIT_FSIZE_BYTES', DEFAULT_RLIMITS.fsize),
    nofile: parse('EVAL_RLIMIT_NOFILE', DEFAULT_RLIMITS.nofile),
    cpu: parse('EVAL_RLIMIT_CPU_SEC', DEFAULT_RLIMITS.cpu),
  };
}

function supervisorRlimits(rlimits) {
  if (!rlimits) return null;
  // Give PID 1 (`child.mjs`) slight headroom over the untrusted child for its bridge socket
  // and Node runtime, while still capping it before `setpriv` drops root privileges.
  const bump = (value, extra) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value + extra : value);
  return {
    ...rlimits,
    nproc: bump(rlimits.nproc, 16),
    nofile: bump(rlimits.nofile, 32),
    cpu: bump(rlimits.cpu, 30),
  };
}

export const namespaceLauncher = (
  uid,
  childScript,
  { rlimits = DEFAULT_RLIMITS, prlimitPath = 'prlimit', hardLimits = readHardLimits() } = {},
) => {
  if (!Number.isInteger(uid) || uid <= 0) throw new IsolationError(`Refusing invalid sandbox uid: ${uid}`);
  const limitArgs = prlimitPath ? buildPrlimitArgs(supervisorRlimits(rlimits), hardLimits) : [];
  const hasLimits = Boolean(prlimitPath && limitArgs.length > 0);
  const execPrefix = hasLimits ? `exec "$1" ${limitArgs.join(' ')} -- ` : 'exec ';
  const shArgs = [
    '-c',
    `ip link set lo up && (${MQUEUE_ISOLATE_CMD}) && ${execPrefix}setpriv --reuid=${uid} --regid=${uid} --clear-groups --no-new-privs --bounding-set=-all --inh-caps=-all node "$0"`,
    childScript,
  ];
  if (hasLimits) shArgs.push(prlimitPath);
  return [
    'unshare',
    [
      '--net',
      '--ipc',
      // The first process of this namespace takes all others with it when it ends.
      '--pid',
      '--fork',
      '--kill-child',
      '--mount-proc',
      '--',
      'sh',
      ...shArgs,
    ],
  ];
};

/** Returns the host `/dev/mqueue` device ID string when mounted as `mqueue`, or `null` on ENOENT/unmounted. */
export function inspectHostMqueue({
  mqueuePath = '/dev/mqueue',
  mountinfoPath = '/proc/self/mountinfo',
  strict = isRootProcess(),
} = {}) {
  let stat;
  try {
    stat = fs.statSync(mqueuePath, { bigint: true });
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    if (strict) throw new IsolationError(`Could not inspect ${mqueuePath}: ${err.message}`);
    return null;
  }
  if (!stat.isDirectory()) return null;
  try {
    const info = fs.readFileSync(mountinfoPath, 'utf8');
    const mounted = info.split('\n').some((line) => line.includes(` ${mqueuePath} `) && line.includes(' - mqueue '));
    return mounted ? String(stat.dev) : null;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    if (strict) throw new IsolationError(`Could not inspect ${mountinfoPath}: ${err.message}`);
    return null;
  }
}

/** Live processes of a user. Zombies are skipped: they can no longer run anything. */
export function processesOf(uid, procRoot = '/proc') {
  const pids = [];
  for (const name of fs.readdirSync(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = fs.readFileSync(path.join(procRoot, name, 'status'), 'utf8');
      const uids = /^Uid:\s+(\d+)\s+(\d+)/m.exec(status);
      const state = /^State:\s+(\S)/m.exec(status)?.[1];
      if (uids && (Number(uids[1]) === uid || Number(uids[2]) === uid) && !'ZX'.includes(state)) {
        pids.push(Number(name));
      }
    } catch {
      // It ended while we looked.
    }
  }
  return pids;
}

/**
 * A second line of defence: the namespace already ended every process. One empty list proves
 * little, because a process that keeps replacing itself can slip through while we look.
 */
export async function killUser(uid, { list = processesOf, kill = process.kill, tries = 60 } = {}) {
  let quiet = 0;
  for (let i = 0; i < tries; i += 1) {
    const pids = list(uid);
    quiet = pids.length === 0 ? quiet + 1 : 0;
    if (quiet === 3) return;
    if (quiet > 0) {
      await sleep(5);
      continue;
    }
    for (const pid of pids) {
      try {
        kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    await sleep(Math.min(20 * (i + 1), 250));
  }
  throw new IsolationError(`Processes of user ${uid} could not be stopped`);
}

/**
 * Removes what a user left in world-writable places, so nothing reaches the next step.
 * Ignores `ENOENT`/`ENOTDIR` explicitly; fails loudly on permission/other errors when root.
 */
export function removeLeftovers(uids, dirs = SHARED_DIRS, { strict = isRootProcess() } = {}) {
  for (const dir of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue;
      if (strict) throw new IsolationError(`Could not read ${dir}: ${err.message}`);
      continue;
    }
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        if (uids.includes(fs.lstatSync(file).uid)) removeTree(file);
      } catch (err) {
        if (err.code !== 'ENOENT') throw new IsolationError(`Could not clean ${file}: ${err.message}`);
      }
    }
  }
}

function capped(stream, max, onOverflow) {
  const chunks = [];
  let size = 0;
  stream.on('data', (chunk) => {
    if (size + chunk.length > max) onOverflow();
    const room = Math.max(0, max - size);
    if (room > 0) chunks.push(chunk.subarray(0, room));
    size += chunk.length;
  });
  stream.on('error', () => {});
  return () => Buffer.concat(chunks).toString('utf8');
}

export function createSandbox({
  childScript,
  launcher = namespaceLauncher,
  uids = { agent: AGENT_UID, tester: TESTER_UID },
  killAll = killUser,
  chown = fs.lchownSync,
  sharedDirs = SHARED_DIRS,
  pathEnv = SAFE_PATH,
  // Differs from the real user only when tests run in a user namespace.
  uidInside = (uid) => uid,
  rlimits = DEFAULT_RLIMITS,
  requirePrlimit = process.platform === 'linux' && isRootProcess(),
  findPrlimit = (envPath) => (process.platform === 'linux' ? findExecutable('prlimit', envPath) : null),
  readHostIpcNs = () => fs.readlinkSync('/proc/self/ns/ipc'),
  readHostMqueue = () => inspectHostMqueue({ strict: isRootProcess() }),
  verifyMqueue = isRootProcess(),
  strictCleanup = isRootProcess(),
} = {}) {
  return {
    uids,
    pathEnv,
    chown,
    killAll,
    cleanShared: () => removeLeftovers([uids.agent, uids.tester], sharedDirs, { strict: strictCleanup }),

    /**
     * Starts a program and resolves when it ends. Rejects with IsolationError when the
     * child could not confirm that it is locked in.
     */
    async run({
      user,
      command,
      args = [],
      cwd,
      env = {},
      bridgeSocket = null,
      fdInput = null,
      rlimits: runRlimits = null,
      timeoutMs,
      signal,
      maxOutputBytes = 8 * 1024 * 1024,
    }) {
      // Fail closed when host IPC namespace cannot be verified before spawning untrusted code.
      let hostIpcNs;
      try {
        hostIpcNs = readHostIpcNs();
      } catch (err) {
        throw new IsolationError(`Could not read host IPC namespace: ${err.message}`);
      }
      if (typeof hostIpcNs !== 'string' || !/^ipc:\[\d+\]$/.test(hostIpcNs.trim())) {
        throw new IsolationError('Host IPC namespace identifier is missing or invalid.');
      }
      hostIpcNs = hostIpcNs.trim();

      const hostMqueueDev = verifyMqueue ? readHostMqueue() : null;

      if (fdInput !== null) {
        if (
          !Number.isInteger(fdInput.fd) ||
          fdInput.fd < 0 ||
          fdInput.fd === 1 ||
          fdInput.fd === 2 ||
          typeof fdInput.data !== 'string'
        ) {
          throw new IsolationError('Invalid private fdInput configuration.');
        }
      }

      const effectiveRlimits = rlimits === null ? null : { ...rlimits, ...(runRlimits ?? {}) };
      const wantsLimits = Boolean(
        effectiveRlimits && Object.values(effectiveRlimits).some((v) => typeof v === 'number' && Number.isFinite(v) && v > 0),
      );
      const prlimitPath = wantsLimits ? findPrlimit(pathEnv) : null;
      if (requirePrlimit && wantsLimits && !prlimitPath) {
        throw new IsolationError('prlimit is required to enforce sandbox resource limits.');
      }

      const uid = uids[user];
      const [cmd, cmdArgs] = launcher(uid, childScript, { rlimits: effectiveRlimits, prlimitPath });
      const stdio = ['pipe', 'pipe', 'pipe', 'pipe'];
      if (fdInput !== null) stdio.push('pipe');

      const child = spawn(cmd, cmdArgs, {
        cwd: '/',
        env: { PATH: pathEnv },
        stdio,
        detached: true,
      });
      const started = Date.now();
      let endedBy = null;
      const stop = (reason) => {
        endedBy ??= reason;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      };
      const stdout = capped(child.stdout, maxOutputBytes, () => stop('output'));
      const stderr = capped(child.stderr, 256 * 1024, () => {});
      const ready = capped(child.stdio[3], 4096, () => {});
      child.stdin.on('error', () => {});
      if (fdInput !== null) {
        child.stdio[4].on('error', () => {});
        child.stdio[4].end(fdInput.data);
      }
      child.stdin.end(
        JSON.stringify({
          uid: uidInside(uid),
          command,
          args,
          cwd,
          bridgeSocket,
          hostIpcNs,
          hostMqueueDev,
          prlimitPath,
          rlimits: prlimitPath ? effectiveRlimits : null,
          inputFd: fdInput !== null ? { from: 4, to: fdInput.fd } : null,
          env: { PATH: pathEnv, LANG: 'C.UTF-8', TERM: 'dumb', NO_COLOR: '1', ...env },
        }),
      );

      const timer = setTimeout(() => stop('timeout'), timeoutMs);
      const onAbort = () => stop('abort');
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();

      const exit = await new Promise((resolve) => {
        child.once('error', (error) => resolve({ error }));
        child.once('exit', (code, sig) => resolve({ code, signal: sig }));
      });
      const durationMs = Date.now() - started;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      stop(null);
      await killAll(uid);
      // Pipes close once every process holding them is gone.
      await Promise.race([
        Promise.all([child.stdout, child.stderr].map((s) => s.closed || new Promise((r) => s.once('close', r)))),
        sleep(2000),
      ]);
      for (const s of [child.stdout, child.stderr, child.stdio[3], child.stdio[4]]) s?.destroy();

      if (exit.error) throw new IsolationError(`Sandbox did not start: ${exit.error.message}`);
      if (ready().split('\n')[0] !== 'isolated' && endedBy !== 'abort') {
        throw new IsolationError(`Sandbox check failed: ${stderr().trim().slice(-500) || 'no detail'}`);
      }
      return {
        exitCode: exit.code,
        signal: exit.signal,
        endedBy,
        durationMs,
        stdout: stdout(),
        stderr: stderr(),
      };
    },
  };
}
