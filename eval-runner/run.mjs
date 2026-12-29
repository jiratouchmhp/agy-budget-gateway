// Test runner main loop: take an attempt, run it, send the result, repeat until none are left.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runAttempt } from './lib/attempt.mjs';
import { emptySpending, fitResult } from './lib/limits.mjs';
import { createProtocolClient, RunOverError } from './lib/protocol.mjs';
import { createSandbox } from './lib/sandbox.mjs';

const HEARTBEAT_MS = 30_000;

export function log(event, fields = {}) {
  console.log(JSON.stringify({ event, ...fields }));
}

export function readEnvironment(env) {
  const { EVAL_RUN_ID: runId, EVAL_RUN_TOKEN: token, EVAL_GATEWAY_URL: gatewayUrl } = env;
  delete env.EVAL_RUN_TOKEN;
  const missing = Object.entries({ EVAL_RUN_ID: runId, EVAL_RUN_TOKEN: token, EVAL_GATEWAY_URL: gatewayUrl })
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length) throw new Error(`Missing ${missing.join(', ')}`);
  const execution = `${env.CLOUD_RUN_EXECUTION ?? 'local'}-${env.CLOUD_RUN_TASK_INDEX ?? '0'}`;
  return { runId, token, gatewayUrl, workerId: `${execution.slice(0, 100)}-${randomBytes(6).toString('hex')}` };
}

/** Works through the run. Returns the exit code. */
export async function work({
  client,
  attemptOptions,
  shutdown,
  heartbeatMs = HEARTBEAT_MS,
  waitMs = () => 4000 + Math.random() * 4000,
  attempt = runAttempt,
}) {
  while (!shutdown.aborted) {
    let claim;
    try {
      claim = await client.claim();
    } catch (err) {
      log(err instanceof RunOverError ? 'run_over' : 'claim_failed', { detail: err.message });
      return err instanceof RunOverError ? 0 : 1;
    }
    if (claim.done) return 0;
    if (!claim.trial) {
      await sleep(waitMs(), undefined, { signal: shutdown }).catch(() => {});
      continue;
    }

    const { trial } = claim;
    const canceled = new AbortController();
    const meter = {};
    const beat = setInterval(async () => {
      try {
        if ((await client.heartbeat(trial.trialId, meter.read?.())).cancel) canceled.abort();
      } catch (err) {
        if (err instanceof RunOverError) canceled.abort();
        else log('heartbeat_failed', { trialId: trial.trialId, detail: err.message });
      }
    }, heartbeatMs);

    log('attempt_start', { trialId: trial.trialId, model: trial.agyModelId, attempt: trial.attempt });
    let dirty = false;
    try {
      let result;
      try {
        result = await attempt(trial, {
          ...attemptOptions,
          meter,
          signal: AbortSignal.any([shutdown, canceled.signal]),
          log: (event, fields) => log(event, { trialId: trial.trialId, ...fields }),
        });
      } catch (err) {
        // Cleaning up failed, so this container is no longer safe to reuse.
        dirty = true;
        result = { ...emptyFailure(), ...err.attempt, outcome: 'infra_error', tests: null, checkRuns: null, errorDetail: err.message };
      }
      if (canceled.signal.aborted) log('attempt_canceled', { trialId: trial.trialId });
      else if (typeof trial.savedDiff === 'string' && shutdown.aborted && result.outcome === 'infra_error') {
        // Re-checks spend nothing; leaving the attempt unclaimed on shutdown lets another worker retry it.
        log('attempt_interrupted', { trialId: trial.trialId });
      } else {
        await client.result(trial.trialId, fitResult(result), { quick: shutdown.aborted });
        log('attempt_sent', { trialId: trial.trialId, outcome: result.outcome });
      }
    } catch (err) {
      if (err instanceof RunOverError) {
        log('run_over', { detail: err.message });
        return 0;
      }
      // The attempt is given to another worker once its heartbeat goes stale.
      log('result_failed', { trialId: trial.trialId, detail: err.message });
    } finally {
      clearInterval(beat);
    }
    if (dirty) return 1;
  }
  return 143;
}

const emptyFailure = () => ({
  outcome: 'infra_error',
  exitCode: null,
  ...emptySpending(),
  steps: 0,
  toolCalls: 0,
  durationMs: 0,
  observedEfforts: [],
  servedModels: [],
  downgraded: false,
  blocked: false,
  files: [],
  diff: '',
  finalText: '',
  tests: null,
  checkRuns: null,
});

async function main() {
  const { runId, token, gatewayUrl, workerId } = readEnvironment(process.env);
  const shutdown = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => shutdown.abort());

  const version = fs.readFileSync('/opt/agy/VERSION', 'utf8').trim();
  const workRoot = '/work';
  const bridgeDir = '/run/bridge';
  fs.mkdirSync(workRoot, { recursive: true, mode: 0o711 });
  fs.mkdirSync(bridgeDir, { recursive: true, mode: 0o711 });

  const client = createProtocolClient({ gatewayUrl, runId, token, workerId, harnessVersion: `agy ${version}` });
  log('runner_start', { runId, workerId, agy: version });
  return work({
    client,
    shutdown: shutdown.signal,
    attemptOptions: {
      sandbox: createSandbox({ childScript: '/opt/eval-child/child.mjs' }),
      upstreamUrl: gatewayUrl,
      workRoot,
      bridgeDir,
      pythonDriver: '/opt/eval-child/python_tests.py',
    },
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      log('runner_failed', { detail: err.message });
      process.exit(1);
    },
  );
}
