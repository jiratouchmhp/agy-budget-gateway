// One attempt from start to finish: agent, diff, hidden tests.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { emptySpending } from './limits.mjs';
import { createModelProxy, sameModelFamily } from './proxy.mjs';
import { IsolationError } from './sandbox.mjs';
import {
  combineRerun,
  expectedTests,
  hasExecutableJs,
  isPlainCheckScript,
  isTestFile,
  judge,
  judgeDetails,
  testCommand,
} from './scoring.mjs';
import { MAX_NEWLY_SKIPPED, skippedTests } from './skips.mjs';
import {
  applyDiff,
  asText,
  buildTestFolder,
  changedFiles,
  chownTree,
  initRepository,
  makeDiff,
  readTree,
  removeTree,
  writeFiles,
} from './workspace.mjs';

export const TEST_TIMEOUT_MS = 60_000;
export const DEFAULT_TIMEOUT_SEC = 900;
export const MAX_TIMEOUT_SEC = 1800;
export const DEFAULT_MAX_ATTEMPT_BUDGET_USD = 1.5;
const BRIDGE_URL = 'http://127.0.0.1:8787';
// Linux refuses a single argument longer than 128 KiB.
const MAX_PROMPT_BYTES = 120_000;
const SAVED_DIFF_ERROR = 'The saved changes could not be applied.';
const PYTHON_SENTINEL_FD = 3;

/** Clamps a requested timeout in seconds against the local `MAX_TIMEOUT_SEC` hard cap. */
export function resolveTimeoutSec(raw, maxTimeoutSec = MAX_TIMEOUT_SEC) {
  const ceiling = Number.isFinite(Number(maxTimeoutSec)) && Number(maxTimeoutSec) > 0
    ? Math.min(Number(maxTimeoutSec), MAX_TIMEOUT_SEC)
    : MAX_TIMEOUT_SEC;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return Math.min(DEFAULT_TIMEOUT_SEC, ceiling);
  return Math.min(value, ceiling);
}

/** Picks the per-trial/per-model spend cap from a claim payload, falling back to the legacy limit. */
export function resolveMaxAttemptBudgetUsd(trial) {
  for (const candidate of [
    trial?.maxAttemptBudgetUsd,
    trial?.limits?.maxAttemptBudgetUsd,
    trial?.limits?.maxCostUsd,
  ]) {
    if (candidate === null || candidate === undefined || candidate === '') continue;
    const value = Number(candidate);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return DEFAULT_MAX_ATTEMPT_BUDGET_USD;
}

/** Last message and status from `agy --output-format stream-json`. */
export function readAgyOutput(stdout) {
  let final = null;
  let text = '';
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const event = JSON.parse(line);
      if (event.event === 'result') final = event.result;
      const step = event.step_update;
      if (step?.step_type === 'agent_response' && step.text_delta) text += step.text_delta;
    } catch {
      // Cut-off line.
    }
  }
  return {
    finalText: String(final?.response || text || ''),
    status: final?.status ?? null,
    error: final?.error ? String(final.error) : null,
  };
}

export function agyArgs({ prompt, agyModelId, timeoutSec }) {
  return [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--model',
    agyModelId,
    '--no-server',
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
    // The runner's own limit always comes first.
    '--print-timeout',
    `${timeoutSec + 60}s`,
  ];
}

const isOutage = (failure) =>
  Boolean(failure) && (failure.status === 0 || failure.status >= 500 || [200, 401, 408, 429].includes(failure.status));

export function decideOutcome({ run, calls, requestedModelId = null }) {
  if (calls.spendLimitHit) {
    return {
      outcome: 'spend_limit',
      status: 'budget_capped',
      retryable: false,
      reason: 'Stopped at the per-attempt spend cap.',
    };
  }
  if (calls.blocked || calls.lastCallError?.status === 403 || calls.lastCallError?.status === 451) {
    return { outcome: 'blocked', retryable: false, reason: 'The Gateway blocked a model call.' };
  }
  if (calls.downgraded) {
    const servedModel = calls.servedModel ?? calls.servedModels?.at(-1) ?? null;
    const switchedModel = servedModel && (!requestedModelId || !sameModelFamily(requestedModelId, servedModel));
    const reason = calls.downgradeTarget
      ? `The Gateway stopped the call instead of switching to ${calls.downgradeTarget}.`
      : switchedModel
        ? `The Gateway answered with ${servedModel} instead of the requested model.`
        : 'The Gateway answered with a different model.';
    return {
      outcome: 'downgraded',
      retryable: false,
      servedModel,
      reason,
    };
  }
  if (isOutage(calls.lastCallError)) {
    const { status, detail } = calls.lastCallError;
    return { outcome: 'infra_error', retryable: true, reason: `Model calls kept failing (${status || 'no answer'}): ${detail}` };
  }
  if (run.endedBy === 'timeout') return { outcome: 'timeout', retryable: false };
  if (calls.steps === 0) return { outcome: 'infra_error', retryable: true, reason: 'agy stopped before any model answered.' };
  return { outcome: 'finished', retryable: false };
}

export async function runAttempt(trial, options) {
  const {
    sandbox,
    upstreamUrl,
    workRoot,
    bridgeDir,
    pythonDriver,
    signal,
    meter = {},
    agentCommand = '/opt/agy/agy',
    testTimeoutMs = TEST_TIMEOUT_MS,
    maxTimeoutSec = MAX_TIMEOUT_SEC,
    upstreamTimeoutMs,
    tlsConfig = null,
    log = () => {},
  } = options;
  const { task, limits } = trial;
  const timeoutSec = resolveTimeoutSec(limits?.timeoutSec, maxTimeoutSec);
  const clampedTestTimeoutMs = Math.min(
    Number.isFinite(Number(testTimeoutMs)) && Number(testTimeoutMs) > 0 ? Number(testTimeoutMs) : TEST_TIMEOUT_MS,
    MAX_TIMEOUT_SEC * 1000,
  );
  const base = fs.mkdtempSync(path.join(workRoot, 'attempt-'));
  fs.chmodSync(base, 0o711);
  // A new name each time: nothing that knew the last socket can find this one.
  const socketDir = path.join(bridgeDir, randomBytes(16).toString('hex'));
  const socket = path.join(socketDir, 'model.sock');
  const stop = new AbortController();
  const maxAttemptBudgetUsd = resolveMaxAttemptBudgetUsd(trial);
  const result = {
    outcome: 'infra_error',
    status: null,
    retryable: true,
    exitCode: null,
    ...emptySpending(),
    steps: 0,
    toolCalls: 0,
    durationMs: 0,
    observedEfforts: [],
    servedModels: [],
    servedModel: null,
    downgraded: false,
    blocked: false,
    files: [],
    diff: '',
    finalText: '',
    tests: null,
    checkRuns: null,
    errorDetail: null,
  };
  let proxy = null;
  const recordCalls = () => {
    const calls = proxy.report();
    for (const key of Object.keys(emptySpending())) result[key] = calls[key];
    result.steps = calls.steps;
    for (const key of ['toolCalls', 'observedEfforts', 'servedModels', 'downgraded', 'blocked']) {
      result[key] = calls[key];
    }
    result.servedModel = calls.servedModel ?? result.servedModels.at(-1) ?? null;
    return calls;
  };
  const personalDirs = (user, tag = user) => {
    const home = path.join(base, `${tag}-home`);
    const tmp = path.join(base, `${tag}-tmp`);
    for (const dir of [home, tmp]) {
      fs.mkdirSync(dir, { mode: 0o700 });
      sandbox.chown(dir, sandbox.uids[user], sandbox.uids[user]);
    }
    return { HOME: home, TMPDIR: tmp };
  };

  try {
    const saved = typeof trial.savedDiff === 'string';
    const repo = path.join(base, 'repo');
    fs.mkdirSync(repo, { mode: 0o700 });
    writeFiles(repo, task.files);

    let outcome = 'finished';
    let ownerUid = process.getuid();
    const notes = [];

    if (saved) {
      try {
        chownTree(repo, sandbox.uids.agent, sandbox.chown, sandbox.uids.agent);
        applyDiff(repo, trial.savedDiff, {
          uid: sandbox.uids.agent,
          gid: sandbox.uids.agent,
          chown: sandbox.chown,
        });
      } catch {
        signal.throwIfAborted();
        result.outcome = 'infra_error';
        result.retryable = false;
        result.errorDetail = SAVED_DIFF_ERROR;
        return result;
      }
      ownerUid = sandbox.uids.agent;
      result.retryable = false;
      signal.throwIfAborted();
    } else {
      if (Buffer.byteLength(task.prompt) > MAX_PROMPT_BYTES) throw new Error('The task prompt is too long.');
      initRepository(repo);
      chownTree(repo, sandbox.uids.agent, sandbox.chown);

      proxy = createModelProxy({
        upstreamUrl,
        apiKey: trial.apiKey,
        modelId: trial.setting.modelId,
        agyModelId: trial.agyModelId,
        rates: trial.rates,
        maxCostUsd: maxAttemptBudgetUsd,
        upstreamTimeoutMs,
        tlsConfig,
        onSpendLimit: () => stop.abort(),
        onDowngraded: () => stop.abort(),
        onBlocked: () => stop.abort(),
      });
      meter.read = proxy.spending;
      fs.mkdirSync(socketDir, { mode: 0o700 });
      fs.chmodSync(socketDir, 0o710);
      sandbox.chown(socketDir, process.getuid(), sandbox.uids.agent);
      await proxy.listen(socket);
      fs.chmodSync(socket, 0o660);
      sandbox.chown(socket, process.getuid(), sandbox.uids.agent);

      const run = await sandbox.run({
        user: 'agent',
        command: agentCommand,
        args: agyArgs({ prompt: task.prompt, agyModelId: trial.agyModelId, timeoutSec }),
        cwd: repo,
        env: {
          ...personalDirs('agent'),
          // Cap Go+cgo OS thread arenas so `agy` stays under `DEFAULT_RLIMITS.as` (3 GiB)
          // even when running on high-core-count hosts (Cloud Run job allocates 2 vCPU).
          GOMAXPROCS: '4',
          AGY_LLM_GATEWAY_URL: BRIDGE_URL,
          AGY_LLM_GATEWAY_API_KEY: 'added-by-the-runner',
          AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
          // Only this ID, so helper agents cannot pick another effort.
          AGY_LLM_GATEWAY_MODELS: trial.agyModelId,
        },
        bridgeSocket: socket,
        timeoutMs: timeoutSec * 1000,
        signal: AbortSignal.any([signal, stop.signal]),
        maxOutputBytes: Math.max(limits.maxOutputBytes, 1024 * 1024),
      });
      // The agent is gone. Close its way out before anything else runs.
      await proxy.close();
      fs.rmSync(socketDir, { recursive: true, force: true });
      const calls = recordCalls();
      result.durationMs = run.durationMs;
      result.exitCode = run.exitCode;
      signal.throwIfAborted();

      const agy = readAgyOutput(run.stdout);
      result.finalText = agy.finalText;
      const decided = decideOutcome({ run, calls, requestedModelId: trial.setting.modelId });
      outcome = decided.outcome;
      result.status = decided.status ?? null;
      result.retryable = decided.retryable ?? outcome === 'infra_error';
      if (outcome === 'blocked') result.blocked = true;
      if (outcome === 'downgraded') {
        result.downgraded = true;
        result.servedModel = decided.servedModel ?? result.servedModel;
      }
      ownerUid = sandbox.uids.agent;
      log('agent_done', { outcome, status: result.status, steps: calls.steps, refused: calls.refused, dropped: calls.dropped, failedCalls: calls.errors.length });
      notes.push(
        decided.reason,
        agy.error ?? (run.exitCode ? run.stderr.trim().slice(-1000) : null),
        run.endedBy === 'output' ? 'agy printed too much and was stopped.' : null,
        calls.missingUsage
          ? `${calls.missingUsage} model calls ended without a token count. Their cost is an estimate.`
          : null,
      );
      if (outcome === 'blocked' || outcome === 'downgraded') {
        removeTree(repo);
        result.outcome = outcome;
        result.errorDetail = notes.filter(Boolean).join('\n') || null;
        return result;
      }
    }

    const tree = readTree(repo, ownerUid);
    result.files = changedFiles(task.files, tree.files);
    result.diff = makeDiff(base, task.files, tree.files);
    removeTree(repo);
    notes.push(
      tree.skipped ? `${tree.skipped} files with unusable names were left out.` : null,
      tree.complete ? null : 'There were too many files to read them all.',
    );
    result.errorDetail = notes.filter(Boolean).join('\n') || null;

    const runInGate = async ({ overlay, testFiles, expectNames = true }) => {
      sandbox.cleanShared();
      // Opaque names keep stage labels out of cwd, HOME and TMPDIR.
      const tag = randomBytes(8).toString('hex');
      const gate = path.join(base, tag);
      fs.mkdirSync(gate);
      fs.chmodSync(gate, 0o710);
      sandbox.chown(gate, process.getuid(), sandbox.uids.tester);
      let env = null;
      try {
        env = personalDirs('tester', tag);
        const folder = path.join(gate, 'files');
        buildTestFolder(folder, tree.files, overlay, sandbox.uids.tester, sandbox.chown);
        const { command, args, parse, sentinel, sentinelFd } = testCommand(
          testFiles,
          task.testRunner,
          pythonDriver,
          { sentinelFd: PYTHON_SENTINEL_FD },
        );
        const run = await sandbox.run({
          user: 'tester',
          command,
          args,
          cwd: folder,
          env,
          ...(sentinel != null ? { fdInput: { fd: sentinelFd, data: `${sentinel}\n` } } : {}),
          timeoutMs: clampedTestTimeoutMs,
          signal,
          maxOutputBytes: 16 * 1024 * 1024,
        });
        const expected = expectNames ? expectedTests(testFiles, task.testRunner) : { names: [], complete: false };
        return { run, parse, expected };
      } finally {
        removeTree(gate);
        if (env) {
          removeTree(env.HOME);
          removeTree(env.TMPDIR);
        }
        sandbox.cleanShared();
      }
    };

    const runExtra = async ({ label, title, overlay, testFiles, expectNames = true, ignoreSkips = false, nullOnTimeout = true, syntheticFileNames = null }) => {
      if (!task.testRunner || testFiles.length === 0) return null;
      try {
        const { run, parse, expected } = await runInGate({ overlay, testFiles, expectNames });
        signal.throwIfAborted();
        if (run.endedBy === 'timeout' && nullOnTimeout) return null;
        if (!run.endedBy && run.exitCode === null && run.signal) return null;
        const parsed = parse(run.stdout);
        if (run.endedBy === 'output' || run.endedBy === 'timeout') parsed.done = false;
        return judgeDetails(expected, parsed, run.exitCode, { label: title, ignoreSkips, syntheticFileNames });
      } catch (err) {
        if (signal.aborted) throw err;
        log('check_run_failed', { label, detail: err.message });
        return null;
      }
    };

    // Run extra checks before hidden tests so untrusted test code never executes after them.
    if (outcome === 'finished' || ((outcome === 'timeout' || outcome === 'spend_limit') && tree.files.size > 0)) {
      const startingFiles = task.testRunner ? task.files.filter((f) => isTestFile(f.path, task.testRunner)) : [];
      const ownFiles = [];
      const ownTextFiles = [];
      if (task.testRunner) {
        for (const [file, bytes] of tree.files) {
          if (!isTestFile(file, task.testRunner)) continue;
          const text = asText(bytes);
          ownFiles.push({ path: file, content: text ?? '' });
          if (text !== null) ownTextFiles.push({ path: file, content: text });
        }
      }
      const emptyNodeFiles = (files) =>
        task.testRunner === 'node'
          ? new Set(files.filter((f) => isTestFile(f.path, 'node') && !hasExecutableJs(f.content)).map((f) => f.path))
          : null;
      const startingRun = await runExtra({
        label: 'starting',
        title: 'The starting tests',
        overlay: startingFiles,
        testFiles: startingFiles,
        nullOnTimeout: false,
        syntheticFileNames: emptyNodeFiles(startingFiles),
      });
      // Ignore Node's synthetic file-level pass for empty files or files that declare tests,
      // while allowing non-empty plain check scripts (no test(...) wrapper) to report a pass.
      const syntheticFileNames =
        task.testRunner === 'node' ? new Set(ownFiles.filter((f) => !isPlainCheckScript(f)).map((f) => f.path)) : null;
      const ownOpts = {
        title: 'The visible tests',
        overlay: [],
        testFiles: ownFiles,
        expectNames: false,
        ignoreSkips: true,
        nullOnTimeout: true,
        syntheticFileNames,
      };
      const firstOwn = await runExtra({ label: 'own-1', ...ownOpts });
      let ownTests = firstOwn?.outcome ?? null;
      let ownObserved = firstOwn?.observed ?? null;
      if (firstOwn && firstOwn.outcome.failedNames.length > 0) {
        const secondOwn = await runExtra({ label: 'own-2', ...ownOpts });
        if (!secondOwn) {
          ownTests = null;
        } else {
          ownTests = combineRerun(firstOwn.outcome, secondOwn.outcome);
          const failed = new Set(ownTests.failedNames);
          const skipped = new Set([...firstOwn.observed.skipped, ...secondOwn.observed.skipped].filter((n) => !failed.has(n)));
          const ran = new Set([...firstOwn.observed.ran, ...secondOwn.observed.ran].filter((n) => !skipped.has(n)));
          ownObserved = { skipped, ran };
        }
      }

      const onSkipError = (file, err) => log('check_run_failed', { label: 'skips', file, detail: err.message });
      const staticBefore = skippedTests(startingFiles, task.testRunner, { onError: onSkipError });
      const staticAfter = skippedTests(ownTextFiles, task.testRunner, { onError: onSkipError });
      const effectiveSkips = (staticSet, observed) => {
        const out = new Set(observed?.skipped ?? []);
        const ran = observed?.ran ?? new Set();
        const ranClasses =
          task.testRunner === 'python'
            ? new Set([...ran].filter((n) => n.includes('.')).map((n) => n.slice(0, n.indexOf('.'))))
            : new Set();
        for (const name of staticSet) if (!ran.has(name) && !ranClasses.has(name)) out.add(name);
        return out;
      };
      const before = effectiveSkips(staticBefore, startingRun?.observed);
      const after = effectiveSkips(staticAfter, ownObserved);
      const newlySkipped = [...after].filter((name) => !before.has(name)).slice(0, MAX_NEWLY_SKIPPED);
      result.checkRuns = { startingTests: startingRun?.outcome ?? null, ownTests, newlySkipped };
    }

    if (outcome === 'finished' && task.hiddenTests.length && task.testRunner) {
      const { run, parse, expected } = await runInGate({ overlay: task.hiddenTests, testFiles: task.hiddenTests });
      signal.throwIfAborted();
      const syntheticFileNames =
        task.testRunner === 'node'
          ? new Set(
              task.hiddenTests
                .filter((f) => isTestFile(f.path, 'node') && !hasExecutableJs(f.content))
                .map((f) => f.path),
            )
          : null;
      result.tests = judgeDetails(expected, parse(run.stdout), run.exitCode, { syntheticFileNames }).outcome;
      log('tests_done', { passed: result.tests.passed, total: result.tests.total });
    }

    result.outcome = outcome;
    return result;
  } catch (err) {
    if (proxy) recordCalls();
    result.outcome = 'infra_error';
    result.status = null;
    result.retryable = true;
    result.tests = null;
    result.checkRuns = null;
    result.errorDetail = signal.aborted ? 'The runner was stopped.' : err.message;
    log('attempt_failed', { isolation: err instanceof IsolationError, detail: result.errorDetail });
    return result;
  } finally {
    await proxy?.close().catch(() => {});
    fs.rmSync(socketDir, { recursive: true, force: true });
    try {
      for (const uid of new Set(Object.values(sandbox.uids))) await sandbox.killAll(uid);
      sandbox.cleanShared();
      removeTree(base);
    } catch (err) {
      // The worker must not take another attempt now. It still reports what this one used.
      throw Object.assign(err, { attempt: result });
    }
  }
}

export async function runHiddenTests({ sandbox, folder, task, pythonDriver, signal, testTimeoutMs = TEST_TIMEOUT_MS, env = {} }) {
  const { command, args, parse, sentinel, sentinelFd } = testCommand(
    task.hiddenTests,
    task.testRunner,
    pythonDriver,
    { sentinelFd: PYTHON_SENTINEL_FD },
  );
  const clampedMs = Math.min(
    Number.isFinite(Number(testTimeoutMs)) && Number(testTimeoutMs) > 0 ? Number(testTimeoutMs) : TEST_TIMEOUT_MS,
    MAX_TIMEOUT_SEC * 1000,
  );
  const run = await sandbox.run({
    user: 'tester',
    command,
    args,
    cwd: folder,
    env,
    ...(sentinel != null ? { fdInput: { fd: sentinelFd, data: `${sentinel}\n` } } : {}),
    timeoutMs: clampedMs,
    signal,
    maxOutputBytes: 16 * 1024 * 1024,
  });
  return judge(expectedTests(task.hiddenTests, task.testRunner), parse(run.stdout), run.exitCode);
}
