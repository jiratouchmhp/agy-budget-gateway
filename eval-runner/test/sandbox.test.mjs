import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildPrlimitArgs,
  DEFAULT_RLIMITS,
  IsolationError,
  killUser,
  MQUEUE_ISOLATE_CMD,
  namespaceLauncher,
  parseProcLimits,
  processesOf,
  readRlimitsFromEnv,
  removeLeftovers,
  SHARED_DIRS,
} from '../lib/sandbox.mjs';
import { canUnshare, localSandbox, RUNNER_ROOT } from './helpers.mjs';

const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('finds live processes of one user and skips zombies', (t) => {
  const proc = temp(t);
  const add = (pid, uid, euid, state) => {
    fs.mkdirSync(path.join(proc, String(pid)));
    fs.writeFileSync(path.join(proc, String(pid), 'status'), `Name:\tx\nState:\t${state} (x)\nUid:\t${uid}\t${euid}\t0\t0\n`);
  };
  add(10, 10001, 10001, 'S');
  add(11, 10001, 10001, 'Z');
  add(12, 0, 0, 'S');
  add(13, 0, 10001, 'R');
  fs.mkdirSync(path.join(proc, 'self'));
  assert.deepEqual(processesOf(10001, proc).sort(), [10, 13]);
});

test('keeps killing until nothing is left, and gives up loudly', async () => {
  const rounds = [[1, 2], [], [3], [], [], []];
  const killed = [];
  await killUser(10001, { list: () => rounds.shift(), kill: (pid) => killed.push(pid) });
  assert.deepEqual(killed, [1, 2, 3], 'one empty list is not proof');
  assert.equal(rounds.length, 0);
  await assert.rejects(killUser(10001, { list: () => [9], kill: () => {}, tries: 2 }), IsolationError);
});

test('removes only what the given users left behind', (t) => {
  const dir = temp(t);
  fs.writeFileSync(path.join(dir, 'a'), '');
  removeLeftovers([process.getuid() + 1], [dir, '/does/not/exist']);
  assert.equal(fs.existsSync(path.join(dir, 'a')), true);
  removeLeftovers([process.getuid()], [dir]);
  assert.equal(fs.existsSync(path.join(dir, 'a')), false);
});

const real = { skip: canUnshare ? false : 'needs unprivileged user namespaces' };

test('the program has no network and a clean environment', real, async (t) => {
  process.env.LEAKED_SECRET = 'nope';
  t.after(() => delete process.env.LEAKED_SECRET);
  const script = `
    const net = require('node:net');
    const out = { env: Object.keys(process.env).sort(), ifs: Object.keys(require('node:os').networkInterfaces()) };
    const s = net.connect({ host: '8.8.8.8', port: 53 });
    s.on('error', (e) => { out.error = e.code; console.log(JSON.stringify(out)); });
    s.on('connect', () => { out.error = null; console.log(JSON.stringify(out)); process.exit(); });`;
  const run = await localSandbox().run({ user: 'agent', command: 'node', args: ['-e', script], cwd: temp(t), timeoutMs: 20_000 });
  const out = JSON.parse(run.stdout);
  assert.equal(out.error, 'ENETUNREACH');
  assert.deepEqual(out.ifs, ['lo']);
  assert.deepEqual(out.env, ['LANG', 'NO_COLOR', 'PATH', 'TERM']);
});

test('refuses to start when a check inside fails', real, async (t) => {
  const marker = path.join(temp(t), 'ran');
  const attempt = (launcher) =>
    localSandbox({ launcher }).run({ user: 'agent', command: 'touch', args: [marker], cwd: '/', timeoutMs: 20_000 });
  const drop = 'exec setpriv --no-new-privs --bounding-set=-all --inh-caps=-all node "$0"';
  await assert.rejects(attempt((_u, c) => ['unshare', ['-r', '--', 'sh', '-c', drop, c]]), /has a network/);
  await assert.rejects(attempt((_u, c) => ['unshare', ['-rn', '--', 'node', c]]), /not empty/);
  await assert.rejects(attempt((_u, c) => ['node', [c]]), /wrong user/);
  await assert.rejects(attempt(() => ['/no/such/program', []]), IsolationError);
  assert.equal(fs.existsSync(marker), false);
});

test('stops at the time limit even with a background process holding the output', real, async (t) => {
  const run = await localSandbox().run({ user: 'agent', command: 'sh', args: ['-c', 'echo hi; sleep 60 & sleep 60'], cwd: temp(t), timeoutMs: 700 });
  assert.equal(run.endedBy, 'timeout');
  assert.match(run.stdout, /hi/);
  assert.ok(run.durationMs < 5000);
});

test('stops a program that prints without end', real, async (t) => {
  const run = await localSandbox().run({ user: 'agent', command: 'yes', cwd: temp(t), timeoutMs: 20_000, maxOutputBytes: 100_000 });
  assert.equal(run.endedBy, 'output');
  assert.equal(run.stdout.length, 100_000);
});

test('nothing outlives the program, not even a process that keeps replacing itself', real, async (t) => {
  const dir = temp(t);
  const beat = path.join(dir, 'beat');
  // Every child leaves the session, starts its successor and ends.
  const script = `
import os, time
if os.fork() == 0:
    os.setsid()
    while True:
        if os.fork():
            os._exit(0)
        with open(${JSON.stringify(beat)}, 'a') as f:
            f.write('x')
        time.sleep(0.002)
time.sleep(0.3)
`;
  const run = await localSandbox().run({ user: 'agent', command: 'python3', args: ['-c', script], cwd: dir, timeoutMs: 20_000 });
  assert.equal(run.exitCode, 0);
  const size = fs.statSync(beat).size;
  assert.ok(size > 10);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(fs.statSync(beat).size, size);
});

test('the program sees only its own processes', real, async (t) => {
  const run = await localSandbox().run({ user: 'agent', command: 'sh', args: ['-c', 'echo /proc/[0-9]* | wc -w'], cwd: temp(t), timeoutMs: 20_000 });
  assert.ok(Number(run.stdout) <= 5, run.stdout);
  const shared = localSandbox({
    launcher: (_u, c) => ['unshare', ['-rn', '--', 'sh', '-c', 'exec setpriv --no-new-privs --bounding-set=-all --inh-caps=-all node "$0"', c]],
  });
  await assert.rejects(shared.run({ user: 'agent', command: 'true', cwd: '/', timeoutMs: 20_000 }), /sees other processes/);
});

test('each run gets its own IPC namespace and isolates /dev/mqueue', real, async (t) => {
  const [, args] = namespaceLauncher(10001, '/opt/eval-child/child.mjs');
  assert.ok(args.includes('--ipc'), 'namespaceLauncher must pass --ipc');
  assert.ok(SHARED_DIRS.includes('/dev/mqueue'), 'SHARED_DIRS must include /dev/mqueue');

  const noIpc = localSandbox({
    launcher: (_u, c) => [
      'unshare',
      ['-rn', '--pid', '--fork', '--kill-child', '--mount-proc', '--', 'sh', '-c', 'ip link set lo up && exec setpriv --no-new-privs --bounding-set=-all --inh-caps=-all node "$0"', c],
    ],
  });
  await assert.rejects(noIpc.run({ user: 'agent', command: 'true', cwd: '/', timeoutMs: 20_000 }), /shares IPC/);

  const key = 0x51a70000 + (process.pid & 0xffff);
  const writeShm = `
import ctypes
libc = ctypes.CDLL('libc.so.6')
libc.shmat.restype = ctypes.c_void_p
sid = libc.shmget(${key}, 64, 0o1000 | 0o666)
assert sid >= 0
ptr = libc.shmat(sid, None, 0)
ctypes.memmove(ptr, b'SECRET_SHM\\x00', 11)
`;
  const readShm = `
import ctypes
libc = ctypes.CDLL('libc.so.6')
sid = libc.shmget(${key}, 64, 0)
print('LEAKED' if sid >= 0 else 'CLEAN')
`;
  const r1 = await localSandbox().run({ user: 'agent', command: 'python3', args: ['-c', writeShm], cwd: temp(t), timeoutMs: 20_000 });
  assert.equal(r1.exitCode, 0);
  const r2 = await localSandbox().run({ user: 'tester', command: 'python3', args: ['-c', readShm], cwd: temp(t), timeoutMs: 20_000 });
  assert.equal(r2.stdout.trim(), 'CLEAN');

  // POSIX message queues also stay private to each invocation (neither mq_open nor /dev/mqueue leaks).
  const qName = `/eval_iso_${process.pid}`;
  const writeMq = `
import ctypes, os
libc = ctypes.CDLL('libc.so.6')
fd = libc.mq_open(b'${qName}', os.O_CREAT | os.O_RDWR, 0o666, None)
if fd < 0:
    libc = ctypes.CDLL('librt.so.1')
    fd = libc.mq_open(b'${qName}', os.O_CREAT | os.O_RDWR, 0o666, None)
assert fd >= 0
`;
  const readMq = `
import ctypes, os
libc = ctypes.CDLL('libc.so.6')
fd = libc.mq_open(b'${qName}', os.O_RDONLY)
visible = fd >= 0 or (os.path.isdir('/dev/mqueue') and '${qName.slice(1)}' in os.listdir('/dev/mqueue'))
print('LEAKED' if visible else 'CLEAN')
`;
  const m1 = await localSandbox().run({ user: 'agent', command: 'python3', args: ['-c', writeMq], cwd: temp(t), timeoutMs: 20_000 });
  if (m1.exitCode === 0) {
    const m2 = await localSandbox().run({ user: 'tester', command: 'python3', args: ['-c', readMq], cwd: temp(t), timeoutMs: 20_000 });
    assert.equal(m2.stdout.trim(), 'CLEAN');
  }
});

test('OPS-08: namespaceLauncher enforces all 5 prlimit caps and clamps to hard limits', () => {
  const [, args] = namespaceLauncher(10001, '/opt/eval-child/child.mjs', { hardLimits: null });
  const script = args[args.indexOf('-c') + 1];
  for (const flag of ['--nproc=', '--as=', '--fsize=', '--nofile=', '--cpu=']) {
    assert.ok(script.includes(flag), `missing ${flag} in ${script}`);
  }
  assert.equal(script.includes('|| true'), false, 'must not silence /dev/mqueue errors');
  assert.equal(MQUEUE_ISOLATE_CMD.includes('|| true'), false);
  assert.throws(() => namespaceLauncher(0, '/opt/eval-child/child.mjs'), IsolationError);

  const clamped = buildPrlimitArgs(DEFAULT_RLIMITS, { nofile: 128, nproc: Infinity, as: 1024 });
  assert.ok(clamped.includes('--nofile=128:128'));
  assert.ok(clamped.includes(`--nproc=${DEFAULT_RLIMITS.nproc}:${DEFAULT_RLIMITS.nproc}`));
  assert.ok(clamped.includes('--as=1024:1024'));

  const parsed = parseProcLimits(
    'Limit                     Soft Limit           Hard Limit           Units\n' +
      'Max open files            512                  2048                 files\n' +
      'Max address space         unlimited            unlimited            bytes\n',
  );
  assert.equal(parsed.nofile, 2048);
  assert.equal(parsed.as, Infinity);

  const envLimits = readRlimitsFromEnv({ EVAL_RLIMIT_NPROC: '64', EVAL_RLIMIT_CPU_SEC: '120' });
  assert.equal(envLimits.nproc, 64);
  assert.equal(envLimits.cpu, 120);
  assert.equal(envLimits.nofile, DEFAULT_RLIMITS.nofile);
  assert.throws(() => readRlimitsFromEnv({ EVAL_RLIMIT_NPROC: '0' }), /Invalid EVAL_RLIMIT_NPROC/);
});

test('OPS-08: real sandbox enforces prlimit and fails closed when prlimit is required but missing', real, async (t) => {
  const run = await localSandbox({
    rlimits: { nproc: null, as: 3 * 1024 * 1024 * 1024, fsize: 8 * 1024 * 1024, nofile: 256, cpu: 30 },
  }).run({
    user: 'agent',
    command: 'cat',
    args: ['/proc/self/limits'],
    cwd: temp(t),
    timeoutMs: 20_000,
  });
  assert.equal(run.exitCode, 0);
  const hard = parseProcLimits(run.stdout);
  assert.ok(hard.fsize <= 8 * 1024 * 1024, `expected fsize <= 8MiB, got ${hard.fsize}`);
  assert.ok(hard.nofile <= 256, `expected nofile <= 256, got ${hard.nofile}`);
  assert.ok(hard.cpu <= 30, `expected cpu <= 30, got ${hard.cpu}`);
  assert.ok(hard.as <= 3 * 1024 * 1024 * 1024, `expected as <= 3GiB, got ${hard.as}`);

  await assert.rejects(
    localSandbox({ findPrlimit: () => null, requirePrlimit: true }).run({
      user: 'agent',
      command: '/bin/true',
      cwd: temp(t),
      timeoutMs: 5_000,
    }),
    /prlimit is required/,
  );

  // Gracefully continues when requirePrlimit is false and prlimit is absent.
  const noPrlimit = await localSandbox({ findPrlimit: () => null, requirePrlimit: false }).run({
    user: 'agent',
    command: '/bin/true',
    cwd: temp(t),
    timeoutMs: 20_000,
  });
  assert.equal(noPrlimit.exitCode, 0);
});

test('OPS-08: fails closed when host or child IPC namespace cannot be read', async (t) => {
  await assert.rejects(
    localSandbox({ readHostIpcNs: () => { throw new Error('EACCES'); } }).run({
      user: 'agent',
      command: 'true',
      cwd: temp(t),
      timeoutMs: 5_000,
    }),
    /Could not read host IPC namespace/,
  );
  await assert.rejects(
    localSandbox({ readHostIpcNs: () => null }).run({
      user: 'agent',
      command: 'true',
      cwd: temp(t),
      timeoutMs: 5_000,
    }),
    /missing or invalid/,
  );

  const childScript = path.join(RUNNER_ROOT, 'child.mjs');
  const missingHost = spawnSync(process.execPath, [childScript], {
    input: JSON.stringify({ uid: process.getuid(), hostIpcNs: null, command: 'true', args: [], cwd: '/', env: {} }),
    encoding: 'utf8',
    timeout: 5_000,
  });
  assert.equal(missingHost.status, 97);
  assert.match(missingHost.stderr, /missing host IPC namespace/);

  const unreadableOwn = spawnSync(process.execPath, [childScript], {
    input: JSON.stringify({
      uid: process.getuid(),
      hostIpcNs: 'ipc:[12345]',
      ipcNsPath: '/nonexistent/ns/ipc',
      command: 'true',
      args: [],
      cwd: '/',
      env: {},
    }),
    encoding: 'utf8',
    timeout: 5_000,
  });
  assert.equal(unreadableOwn.status, 97);
  assert.match(unreadableOwn.stderr, /cannot verify IPC namespace/);
});

test('OPS-21: removeLeftovers ignores ENOENT and fails loudly on EACCES in strict mode', (t) => {
  const dir = temp(t);
  const locked = path.join(dir, 'locked');
  fs.mkdirSync(locked, { mode: 0o000 });
  try {
    if (process.getuid() !== 0) {
      assert.throws(() => removeLeftovers([process.getuid()], ['/no/such/dir', locked], { strict: true }), IsolationError);
      assert.doesNotThrow(() => removeLeftovers([process.getuid()], ['/no/such/dir', locked], { strict: false }));
    }
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});

test('OPS-21: child.mjs rejects un-isolated /dev/mqueue when verifyMqueue is enabled', real, async (t) => {
  const ok = await localSandbox({ verifyMqueue: true }).run({
    user: 'agent',
    command: 'true',
    cwd: temp(t),
    timeoutMs: 20_000,
  });
  assert.equal(ok.exitCode, 0);

  if (fs.existsSync('/dev/mqueue')) {
    const noMqueueIsolate = localSandbox({
      verifyMqueue: true,
      readHostMqueue: () => String(fs.statSync('/dev/mqueue', { bigint: true }).dev),
      launcher: (_u, c) => [
        'unshare',
        ['-rn', '--ipc', '--pid', '--fork', '--kill-child', '--mount-proc', '--', 'sh', '-c', 'ip link set lo up && exec setpriv --no-new-privs --bounding-set=-all --inh-caps=-all node "$0"', c],
      ],
    });
    await assert.rejects(
      noMqueueIsolate.run({ user: 'agent', command: 'true', cwd: temp(t), timeoutMs: 20_000 }),
      /shares \/dev\/mqueue/,
    );
  }
});
