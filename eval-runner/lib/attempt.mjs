// One attempt from start to finish: agent, diff, hidden tests.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { emptySpending } from './limits.mjs';
import { createModelProxy } from './proxy.mjs';
import { IsolationError } from './sandbox.mjs';
import { combineRerun, expectedTests, isTestFile, judge, judgeDetails, testCommand } from './scoring.mjs';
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
const BRIDGE_URL = 'http://127.0.0.1:8787';
// Linux refuses a single argument longer than 128 KiB.
const MAX_PROMPT_BYTES = 120_000;
const SAVED_DIFF_ERROR = 'The saved changes could not be applied.';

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
  Boolean(failure) && (failure.status === 0 || failure.status >= 500 || [200, 401, 403, 408, 429].includes(failure.status));

export function decideOutcome({ run, calls }) {
  if (calls.spendLimitHit) return { outcome: 'spend_limit' };
  if (calls.blocked) return { outcome: 'infra_error', reason: 'The Gateway blocked a model call.' };
  if (calls.downgraded) {
    return { outcome: 'infra_error', reason: 'The Gateway answered with a different model.' };
  }
  if (isOutage(calls.lastCallError)) {
    const { status, detail } = calls.lastCallError;
    return { outcome: 'infra_error', reason: `Model calls kept failing (${status || 'no answer'}): ${detail}` };
  }
  if (run.endedBy === 'timeout') return { outcome: 'timeout' };
  if (calls.steps === 0) return { outcome: 'infra_error', reason: 'agy stopped before any model answered.' };
  return { outcome: 'finished' };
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
    log = () => {},
  } = options;
  const { task, limits } = trial;
  const base = fs.mkdtempSync(path.join(workRoot, 'attempt-'));
  fs.chmodSync(base, 0o711);
  // A new name each time: nothing that knew the last socket can find this one.
  const socketDir = path.join(bridgeDir, randomBytes(16).toString('hex'));
  const socket = path.join(socketDir, 'model.sock');
  const spend = new AbortController();
  const result = {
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
        applyDiff(repo, trial.savedDiff);
      } catch {
        signal.throwIfAborted();
        result.outcome = 'infra_error';
        result.errorDetail = SAVED_DIFF_ERROR;
        return result;
      }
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
        maxCostUsd: limits.maxCostUsd,
        onSpendLimit: () => spend.abort(),
      });
      meter.read = proxy.spending;
      fs.mkdirSync(socketDir);
      fs.chmodSync(socketDir, 0o711);
      await proxy.listen(socket);
      fs.chmodSync(socket, 0o666);

      const run = await sandbox.run({
        user: 'agent',
        command: agentCommand,
        args: agyArgs({ prompt: task.prompt, agyModelId: trial.agyModelId, timeoutSec: limits.timeoutSec }),
        cwd: repo,
        env: {
          ...personalDirs('agent'),
          AGY_LLM_GATEWAY_URL: BRIDGE_URL,
          AGY_LLM_GATEWAY_API_KEY: 'added-by-the-runner',
          AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
          // Only this ID, so helper agents cannot pick another effort.
          AGY_LLM_GATEWAY_MODELS: trial.agyModelId,
        },
        bridgeSocket: socket,
        timeoutMs: limits.timeoutSec * 1000,
        signal: AbortSignal.any([signal, spend.signal]),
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
      const decided = decideOutcome({ run, calls });
      outcome = decided.outcome;
      ownerUid = sandbox.uids.agent;
      log('agent_done', { outcome, steps: calls.steps, refused: calls.refused, dropped: calls.dropped, failedCalls: calls.errors.length });
      notes.push(
        decided.reason,
        agy.error ?? (run.exitCode ? run.stderr.trim().slice(-1000) : null),
        run.endedBy === 'output' ? 'agy printed too much and was stopped.' : null,
        calls.missingUsage
          ? `${calls.missingUsage} model calls ended without a token count. Their cost is an estimate.`
          : null,
      );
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
        const { command, args, parse } = testCommand(testFiles, task.testRunner, pythonDriver);
        const run = await sandbox.run({
          user: 'tester',
          command,
          args,
          cwd: folder,
          env,
          timeoutMs: testTimeoutMs,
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
      const startingRun = await runExtra({
        label: 'starting',
        title: 'The starting tests',
        overlay: startingFiles,
        testFiles: startingFiles,
        nullOnTimeout: false,
      });
      const syntheticFileNames = task.testRunner === 'node' ? new Set(ownFiles.map((f) => f.path)) : null;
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
      result.tests = judge(expected, parse(run.stdout), run.exitCode);
      log('tests_done', { passed: result.tests.passed, total: result.tests.total });
    }

    result.outcome = outcome;
    return result;
  } catch (err) {
    if (proxy) recordCalls();
    result.outcome = 'infra_error';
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

export async function runHiddenTests({ sandbox, folder, task, pythonDriver, signal, testTimeoutMs, env }) {
  const { command, args, parse } = testCommand(task.hiddenTests, task.testRunner, pythonDriver);
  const run = await sandbox.run({
    user: 'tester',
    command,
    args,
    cwd: folder,
    env,
    timeoutMs: testTimeoutMs,
    signal,
    maxOutputBytes: 16 * 1024 * 1024,
  });
  return judge(expectedTests(task.hiddenTests, task.testRunner), parse(run.stdout), run.exitCode);
}
