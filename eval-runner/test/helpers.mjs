import { spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { createSandbox, DEFAULT_RLIMITS, MQUEUE_ISOLATE_CMD } from '../lib/sandbox.mjs';

export const RUNNER_ROOT = path.resolve(import.meta.dirname, '..');
const OWN_PROCESSES = ['--ipc', '--pid', '--fork', '--kill-child', '--mount-proc'];
export const canUnshare = spawnSync('unshare', ['-rn', ...OWN_PROCESSES, 'ip', 'link', 'set', 'lo', 'up']).status === 0;

/** The real sandbox, minus switching users: a user namespace stands in for root here. */
export function localSandbox(overrides = {}) {
  const me = process.getuid();
  return createSandbox({
    childScript: path.join(RUNNER_ROOT, 'child.mjs'),
    launcher: (_uid, child) => [
      'unshare',
      [
        '-rn',
        ...OWN_PROCESSES,
        '--',
        'sh',
        '-c',
        `ip link set lo up && (${MQUEUE_ISOLATE_CMD}) && exec setpriv --no-new-privs --bounding-set=-all --inh-caps=-all node "$0"`,
        child,
      ],
    ],
    uids: { agent: me, tester: me },
    uidInside: () => 0,
    killAll: async () => {},
    chown: () => {},
    sharedDirs: [],
    pathEnv: process.env.PATH,
    // In an unprivileged user namespace Linux still accounts RLIMIT_NPROC against the host user's
    // total process/thread count, so skip only nproc here while keeping as/fsize/nofile/cpu active.
    rlimits: { ...DEFAULT_RLIMITS, nproc: null },
    requirePrlimit: false,
    ...overrides,
  });
}

export async function listen(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

export const frame = (body) => `data: ${JSON.stringify(body)}\r\n\r\n`;

export function reply(res, frames, headers = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream', ...headers });
  for (const f of frames) res.write(frame(f));
  res.end();
}

export const RATES = { inputUsdPer1m: 1, cachedInputUsdPer1m: 0.1, outputUsdPer1m: 10 };

export const trialFor = (task, extra = {}) => ({
  trialId: 'trial-1',
  attempt: 1,
  setting: { modelId: 'gemini-4-neon', effort: 'xhigh' },
  agyModelId: 'gemini-4-neon-xhigh',
  thinkingLevel: 'XHIGH',
  task: { title: 't', prompt: 'Fix it.', files: [], hiddenTests: [], testRunner: 'node', ...task },
  apiKey: 'sk-secret-key',
  limits: { timeoutSec: 60, maxCostUsd: 1.5, maxOutputBytes: 1024 * 1024 },
  rates: RATES,
  ...extra,
});
