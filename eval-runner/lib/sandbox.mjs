// Runs untrusted programs as an unprivileged user with no network and its own process list.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { removeTree } from './workspace.mjs';

export const AGENT_UID = 10001;
export const TESTER_UID = 10002;
const SAFE_PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
export const SHARED_DIRS = ['/tmp', '/var/tmp', '/dev/shm', '/dev/mqueue', '/run/lock'];

export class IsolationError extends Error {}

export const namespaceLauncher = (uid, childScript) => [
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
    '-c',
    `ip link set lo up && (if [ -d /dev/mqueue ]; then mount -t mqueue mqueue /dev/mqueue 2>/dev/null || umount -l /dev/mqueue 2>/dev/null || true; fi) && exec setpriv --reuid=${uid} --regid=${uid} --clear-groups --no-new-privs --bounding-set=-all --inh-caps=-all node "$0"`,
    childScript,
  ],
];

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

/** Removes what a user left in world-writable places, so nothing reaches the next step. */
export function removeLeftovers(uids, dirs = SHARED_DIRS) {
  for (const dir of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        if (uids.includes(fs.lstatSync(file).uid)) removeTree(file);
      } catch (err) {
        if (err.code !== 'ENOENT') throw new IsolationError(`Could not clean ${file}`);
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
} = {}) {
  return {
    uids,
    pathEnv,
    chown,
    killAll,
    cleanShared: () => removeLeftovers([uids.agent, uids.tester], sharedDirs),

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
      timeoutMs,
      signal,
      maxOutputBytes = 8 * 1024 * 1024,
    }) {
      const uid = uids[user];
      const [cmd, cmdArgs] = launcher(uid, childScript);
      const child = spawn(cmd, cmdArgs, {
        cwd: '/',
        env: { PATH: pathEnv },
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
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
      let hostIpcNs = null;
      try {
        hostIpcNs = fs.readlinkSync('/proc/self/ns/ipc');
      } catch {
        // Unavailable without procfs namespace links.
      }
      child.stdin.end(
        JSON.stringify({
          uid: uidInside(uid),
          command,
          args,
          cwd,
          bridgeSocket,
          hostIpcNs,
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
      for (const s of [child.stdout, child.stderr, child.stdio[3]]) s?.destroy();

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
