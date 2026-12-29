// Runs inside the sandbox as the unprivileged user. Confirms the lock-in, opens the loopback
// bridge when asked, then starts the program. Reads its orders from stdin; holds no secrets.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';

const BRIDGE_PORT = 8787;
const config = JSON.parse(fs.readFileSync(0, 'utf8'));

function problems() {
  const found = [];
  const status = fs.readFileSync('/proc/self/status', 'utf8');
  const field = (name) => new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(status)?.[1].trim();
  if (process.getuid() !== config.uid || process.geteuid() !== config.uid) found.push('wrong user');
  for (const name of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) {
    if (!/^0+$/.test(field(name) ?? '')) found.push(`${name} is not empty`);
  }
  if (process.pid !== 1) found.push('sees other processes');
  if (config.hostIpcNs) {
    let ownIpcNs = null;
    try {
      ownIpcNs = fs.readlinkSync('/proc/self/ns/ipc');
    } catch {
      ownIpcNs = null;
    }
    if (ownIpcNs === config.hostIpcNs) found.push('shares IPC');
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
  const child = spawn(config.command, config.args, {
    cwd: config.cwd,
    env: config.env,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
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
