// Runs inside the sandbox as the unprivileged user. Confirms the lock-in, opens the loopback
// bridge when asked, applies per-process rlimits, then starts the program. Reads its orders
// from stdin; holds no secrets.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';

const BRIDGE_PORT = 8787;
const RLIMIT_FLAGS = {
  nproc: '--nproc',
  as: '--as',
  fsize: '--fsize',
  nofile: '--nofile',
  cpu: '--cpu',
};
const PROC_LIMIT_LABELS = {
  'Max processes': 'nproc',
  'Max address space': 'as',
  'Max file size': 'fsize',
  'Max open files': 'nofile',
  'Max cpu time': 'cpu',
};
const config = JSON.parse(fs.readFileSync(0, 'utf8'));

function readHardLimits() {
  const hard = {};
  let text = '';
  try {
    text = fs.readFileSync('/proc/self/limits', 'utf8');
  } catch {
    return hard;
  }
  for (const line of text.split('\n')) {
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

function buildPrlimitArgs(rlimits) {
  if (!rlimits || typeof rlimits !== 'object') return [];
  const hard = readHardLimits();
  const args = [];
  for (const [key, flag] of Object.entries(RLIMIT_FLAGS)) {
    const raw = rlimits[key];
    if (raw === null || raw === undefined) continue;
    let value = Math.floor(Number(raw));
    if (!Number.isFinite(value) || value <= 0) continue;
    if (typeof hard[key] === 'number' && Number.isFinite(hard[key]) && hard[key] > 0) {
      value = Math.min(value, hard[key]);
    }
    args.push(`${flag}=${value}:${value}`);
  }
  return args;
}

function problems() {
  const found = [];
  const status = fs.readFileSync('/proc/self/status', 'utf8');
  const field = (name) => new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(status)?.[1].trim();
  if (process.getuid() !== config.uid || process.geteuid() !== config.uid) found.push('wrong user');
  for (const name of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) {
    if (!/^0+$/.test(field(name) ?? '')) found.push(`${name} is not empty`);
  }
  if (process.pid !== 1) found.push('sees other processes');
  // Fail closed whenever the host or child IPC namespace cannot be verified.
  if (typeof config.hostIpcNs !== 'string' || !/^ipc:\[\d+\]$/.test(config.hostIpcNs.trim())) {
    found.push('missing host IPC namespace');
  } else {
    let ownIpcNs = null;
    try {
      ownIpcNs = fs.readlinkSync(config.ipcNsPath ?? '/proc/self/ns/ipc');
    } catch {
      ownIpcNs = null;
    }
    if (typeof ownIpcNs !== 'string' || !/^ipc:\[\d+\]$/.test(ownIpcNs.trim())) {
      found.push('cannot verify IPC namespace');
    } else if (ownIpcNs.trim() === config.hostIpcNs.trim()) {
      found.push('shares IPC');
    }
  }
  if (config.hostMqueueDev !== null && config.hostMqueueDev !== undefined) {
    try {
      const ownDev = String(fs.statSync(config.mqueuePath ?? '/dev/mqueue', { bigint: true }).dev);
      if (ownDev === String(config.hostMqueueDev)) found.push('shares /dev/mqueue');
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') found.push('cannot verify /dev/mqueue');
    }
  }
  if (field('NoNewPrivs') !== '1') found.push('privileges can grow');
  const outside = Object.keys(os.networkInterfaces()).filter((name) => name !== 'lo');
  if (outside.length) found.push('has a network');
  const routes = fs.existsSync('/proc/net/route') ? fs.readFileSync('/proc/net/route', 'utf8') : '';
  if (routes.trim().split('\n').length > 1) found.push('has a route out');
  return found;
}

const found = problems();
if (found.length) {
  console.error(`not isolated: ${found.join(', ')}`);
  process.exit(97);
}

function start() {
  fs.writeSync(3, 'isolated\n');
  fs.closeSync(3);

  const stdio = ['ignore', 'inherit', 'inherit'];
  const inputFd = config.inputFd;
  if (inputFd && Number.isInteger(inputFd.from) && inputFd.from >= 4 && Number.isInteger(inputFd.to) && inputFd.to >= 0 && inputFd.to !== 1 && inputFd.to !== 2) {
    while (stdio.length <= inputFd.to) stdio.push('ignore');
    stdio[inputFd.to] = inputFd.from;
  }

  let command = config.command;
  let args = config.args;
  if (config.prlimitPath && config.rlimits) {
    const limitArgs = buildPrlimitArgs(config.rlimits);
    if (limitArgs.length > 0) {
      command = config.prlimitPath;
      args = [...limitArgs, '--', config.command, ...config.args];
    }
  }

  const child = spawn(command, args, {
    cwd: config.cwd,
    env: config.env,
    stdio,
  });
  if (inputFd && Number.isInteger(inputFd.from) && inputFd.from >= 4) {
    try {
      fs.closeSync(inputFd.from);
    } catch {
      // Already closed.
    }
  }
  child.on('error', (err) => {
    console.error(`could not start: ${err.message}`);
    process.exit(127);
  });
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 128 : 1)));
}

if (config.bridgeSocket) {
  const server = net.createServer({ allowHalfOpen: true }, (inner) => {
    const outer = net.connect({ path: config.bridgeSocket, allowHalfOpen: true });
    inner.pipe(outer).pipe(inner);
    inner.on('error', () => outer.destroy());
    outer.on('error', () => inner.destroy());
    inner.on('close', () => outer.destroy());
    outer.on('close', () => inner.destroy());
  });
  server.on('error', (err) => {
    console.error(`bridge failed: ${err.message}`);
    process.exit(97);
  });
  server.listen(BRIDGE_PORT, '127.0.0.1', start);
} else {
  start();
}
