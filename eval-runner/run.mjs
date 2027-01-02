// Test runner main loop: take an attempt, run it, send the result, repeat until none are left.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { MAX_TIMEOUT_SEC, resolveTimeoutSec, runAttempt } from './lib/attempt.mjs';
import { emptySpending, fitResult } from './lib/limits.mjs';
import { createProtocolClient, RunOverError } from './lib/protocol.mjs';
import { DEFAULT_UPSTREAM_TIMEOUT_MS } from './lib/proxy.mjs';
import { createSandbox, readRlimitsFromEnv } from './lib/sandbox.mjs';
import { createTlsFetch, readTlsConfig } from './lib/tls.mjs';

const HEARTBEAT_MS = 30_000;
const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform';
const SECRET_MANAGER_BASE_URL = 'https://secretmanager.googleapis.com/v1';
const SECRET_RESOURCE_RE =
  /^projects\/[a-z0-9.:-]+\/secrets\/[A-Za-z0-9_-]{1,255}(?:\/versions\/(?:latest|[0-9]+))?$/;

export function log(event, fields = {}) {
  console.log(JSON.stringify({ event, ...fields }));
}

function readOptionalPositiveNumber(env, name) {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid ${name}: expected a positive number.`);
  }
  return value;
}

export function readEnvironment(env) {
  const runId = env.EVAL_RUN_ID;
  const gatewayUrl = env.EVAL_GATEWAY_URL;
  const tokenFile = env.EVAL_RUN_TOKEN_FILE?.trim() || '';
  const rawTokenSecret = env.EVAL_RUN_TOKEN_SECRET?.trim() || '';
  const envToken = env.EVAL_RUN_TOKEN;
  delete env.EVAL_RUN_TOKEN;
  delete env.EVAL_RUN_TOKEN_FILE;
  delete env.EVAL_RUN_TOKEN_SECRET;

  let token = null;
  let tokenSecret = null;
  let tokenSource = 'none';
  if (tokenFile) {
    if (tokenFile.includes('\0')) throw new Error('Invalid EVAL_RUN_TOKEN_FILE path.');
    let raw;
    try {
      raw = fs.readFileSync(tokenFile, 'utf8').trim();
    } catch (err) {
      throw new Error(`Could not read EVAL_RUN_TOKEN_FILE: ${err.message}`);
    }
    if (!raw) throw new Error('EVAL_RUN_TOKEN_FILE is empty.');
    token = raw;
    tokenSource = 'file';
  } else if (rawTokenSecret) {
    if (!SECRET_RESOURCE_RE.test(rawTokenSecret)) {
      throw new Error('Invalid EVAL_RUN_TOKEN_SECRET resource name.');
    }
    tokenSecret = rawTokenSecret.includes('/versions/') ? rawTokenSecret : `${rawTokenSecret}/versions/latest`;
    tokenSource = 'secret_manager';
  } else if (envToken) {
    token = envToken;
    tokenSource = 'env';
  }

  const missing = Object.entries({
    EVAL_RUN_ID: runId,
    EVAL_RUN_TOKEN: token || tokenSecret,
    EVAL_GATEWAY_URL: gatewayUrl,
  })
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length) throw new Error(`Missing ${missing.join(', ')}`);

  const execution = `${env.CLOUD_RUN_EXECUTION ?? 'local'}-${env.CLOUD_RUN_TASK_INDEX ?? '0'}`;
  const rawMaxTimeout = readOptionalPositiveNumber(env, 'EVAL_MAX_TIMEOUT_SEC');
  const rawUpstreamTimeout = readOptionalPositiveNumber(env, 'EVAL_UPSTREAM_TIMEOUT_MS');
  const maxTimeoutSec = rawMaxTimeout !== undefined ? resolveTimeoutSec(rawMaxTimeout, MAX_TIMEOUT_SEC) : MAX_TIMEOUT_SEC;
  const upstreamTimeoutMs =
    rawUpstreamTimeout !== undefined
      ? Math.min(rawUpstreamTimeout, MAX_TIMEOUT_SEC * 1000)
      : DEFAULT_UPSTREAM_TIMEOUT_MS;

  return {
    runId,
    token,
    tokenSecret,
    tokenSource,
    gatewayUrl,
    maxTimeoutSec,
    upstreamTimeoutMs,
    workerId: `${execution.slice(0, 100)}-${randomBytes(6).toString('hex')}`,
  };
}

/**
 * Resolves the run token: returns `token` directly when loaded from `EVAL_RUN_TOKEN_FILE`
 * or `EVAL_RUN_TOKEN`, or fetches `tokenSecret` from GCP Secret Manager via Workload Identity.
 */
export async function resolveRunToken(
  { token, tokenSecret },
  { fetchImpl = fetch, metadataFetchImpl = fetch, tokenFetcher = null } = {},
) {
  if (token) return token;
  if (!tokenSecret) throw new Error('Missing EVAL_RUN_TOKEN');
  if (!SECRET_RESOURCE_RE.test(tokenSecret)) {
    throw new Error('Invalid EVAL_RUN_TOKEN_SECRET resource name.');
  }
  const normalized = tokenSecret.includes('/versions/') ? tokenSecret : `${tokenSecret}/versions/latest`;
  let accessToken;
  if (tokenFetcher) {
    accessToken = String(await tokenFetcher()).trim();
  } else {
    const metaRes = await metadataFetchImpl(METADATA_TOKEN_URL, {
      method: 'GET',
      headers: { 'Metadata-Flavor': 'Google' },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (!metaRes.ok) throw new Error(`Metadata token request answered HTTP ${metaRes.status}`);
    const metaBody = await metaRes.json();
    accessToken = String(metaBody?.access_token ?? '').trim();
  }
  if (!accessToken) throw new Error('Could not get a Google Cloud access token for EVAL_RUN_TOKEN_SECRET.');

  const secretRes = await fetchImpl(`${SECRET_MANAGER_BASE_URL}/${normalized}:access`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!secretRes.ok) throw new Error(`Secret Manager answered HTTP ${secretRes.status}`);
  const secretBody = await secretRes.json();
  const encoded = String(secretBody?.payload?.data ?? '').trim();
  if (!encoded) throw new Error('Secret Manager response missing payload data.');
  const decoded = Buffer.from(encoded, 'base64').toString('utf8').trim();
  if (!decoded) throw new Error('EVAL_RUN_TOKEN_SECRET payload is empty.');
  return decoded;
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
  const config = readEnvironment(process.env);
  const { runId, gatewayUrl, workerId, maxTimeoutSec, upstreamTimeoutMs, tokenSource } = config;
  const tlsConfig = readTlsConfig(process.env);
  const rlimits = readRlimitsFromEnv(process.env);
  const shutdown = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => shutdown.abort());

  try {
    const token = await resolveRunToken(config, {
      fetchImpl: tlsConfig.enabled ? createTlsFetch(tlsConfig) : fetch,
    });
    const version = fs.readFileSync('/opt/agy/VERSION', 'utf8').trim();
    const workRoot = '/work';
    const bridgeDir = '/run/bridge';
    fs.mkdirSync(workRoot, { recursive: true, mode: 0o711 });
    fs.mkdirSync(bridgeDir, { recursive: true, mode: 0o711 });

    const client = createProtocolClient({
      gatewayUrl,
      runId,
      token,
      workerId,
      harnessVersion: `agy ${version}`,
      tlsConfig,
    });
    log('runner_start', { runId, workerId, agy: version, tokenSource });
    return await work({
      client,
      shutdown: shutdown.signal,
      attemptOptions: {
        sandbox: createSandbox({ childScript: '/opt/eval-child/child.mjs', rlimits }),
        upstreamUrl: gatewayUrl,
        workRoot,
        bridgeDir,
        pythonDriver: '/opt/eval-child/python_tests.py',
        maxTimeoutSec,
        upstreamTimeoutMs,
        tlsConfig,
      },
    });
  } finally {
    tlsConfig.destroy();
  }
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
