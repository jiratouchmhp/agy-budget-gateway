import path from 'node:path';
import type { Action } from './actions.ts';
import { Cache, makeKey } from './cache.ts';
import { checkConfig, ConfigError, stepsBefore, type Config, type Problem, type Step } from './config.ts';
import {
  depsChangedSince,
  EMPTY_DEPS,
  missingOutputs,
  putBack,
  readDeps,
  readInputs,
  readOutputs,
  realRootOf,
  removeOutputs,
  snapshotForDeps,
} from './files.ts';

export interface BuildOptions {
  /** The project folder. */
  root: string;
  config: Config;
  actions: Record<string, Action>;
  /** Default: `.cache` in the project folder. */
  cacheDir?: string;
  env?: Record<string, string | undefined>;
  /** How many steps may run at the same time. */
  jobs?: number;
  /** Maximum total byte size of stored output files in the cache. */
  maxBytes?: number;
  /** When set, build only these steps and the steps before them. */
  only?: string[];
  /** Cancels the build when aborted. */
  signal?: AbortSignal;
}

export interface StepResult {
  name: string;
  status: 'ran' | 'cached' | 'failed' | 'skipped';
  error?: string;
}

export interface BuildResult {
  ok: boolean;
  aborted?: boolean;
  steps: StepResult[];
}

/** For each project folder the end of the last build that was asked for. */
const lastBuilds = new Map<string, Promise<void>>();

/** Runs the steps that need it. Snapshots options at call time and queues per project folder. */
export function build(options: BuildOptions): Promise<BuildResult> {
  const { signal } = options;
  const snapConfig = structuredClone(options.config);
  const snapEnv = { ...(options.env ?? {}) };
  const snapOnly = options.only === undefined ? undefined : [...options.only];
  const abortedResult = (): BuildResult => ({
    ok: false,
    aborted: true,
    steps: (snapConfig.steps ?? []).map(({ name }) => ({ name, status: 'skipped' })),
  });

  if (signal?.aborted) return Promise.resolve(abortedResult());

  const folder = realRootOf(options.root);
  const prev = lastBuilds.get(folder) ?? Promise.resolve();
  let releaseTurn!: () => void;
  let failTurn!: (err: unknown) => void;
  const turnDone = new Promise<void>((resolve, rejectTurn) => {
    releaseTurn = resolve;
    failTurn = rejectTurn;
  });
  lastBuilds.set(folder, turnDone);
  const finishTurn = () => {
    releaseTurn();
    if (lastBuilds.get(folder) === turnDone) lastBuilds.delete(folder);
  };

  let canceled = false;
  return new Promise<BuildResult>((resolve, reject) => {
    const onAbortWhileQueued = () => {
      canceled = true;
      resolve(abortedResult());
    };
    signal?.addEventListener('abort', onAbortWhileQueued, { once: true });

    prev.then(() => {
      signal?.removeEventListener('abort', onAbortWhileQueued);
      if (canceled || signal?.aborted) {
        if (!canceled) resolve(abortedResult());
        finishTurn();
        return;
      }
      buildNow({ ...options, config: snapConfig, env: snapEnv, only: snapOnly })
        .then(
          (r) => {
            resolve(r);
            finishTurn();
          },
          (err) => {
            reject(err);
            failTurn(err);
          },
        );
    }, reject);
  });
}

async function buildNow(options: BuildOptions): Promise<BuildResult> {
  const { root, config, actions, cacheDir = path.join(root, '.cache'), env = {}, jobs = 4, maxBytes, only, signal } = options;
  const problems: Problem[] = checkConfig(config, actions);
  if (only !== undefined) {
    const known = new Set(config.steps.map((step) => step.name));
    const seen = new Set(problems.map((p) => `${p.step}\0${p.code}`));
    for (const name of only) {
      const tag = `${name}\0unknown-step`;
      if (!known.has(name) && !seen.has(tag)) {
        seen.add(tag);
        problems.push({ step: name, code: 'unknown-step' });
      }
    }
  }
  if (problems.length > 0) throw new ConfigError(problems);

  const { steps } = config;
  const poolLimits = config.pools ?? {};
  const cache = new Cache(cacheDir);
  const before = stepsBefore(steps);

  const selected = new Set<string>();
  if (only === undefined) {
    for (const step of steps) selected.add(step.name);
  } else {
    for (const name of only) {
      selected.add(name);
      for (const dep of before.get(name)!) selected.add(dep);
    }
  }

  function clearStep(step: Step): void {
    const targets = [...(step.outputs ?? [])];
    if (step.deps !== undefined) targets.push(step.deps);
    removeOutputs(root, targets);
  }

  function forbiddenOf(step: Step): string[] {
    return steps
      .filter((other) => other === step || !before.get(step.name)!.has(other.name))
      .flatMap((other) => other.outputs ?? []);
  }

  /** Only right when all steps before this one are done, because their outputs count too. */
  function keyOf(step: Step): string {
    const earlier = steps.filter(({ name }) => before.get(step.name)!.has(name));
    return makeKey({
      action: step.action,
      version: actions[step.action].version,
      settings: step.settings ?? {},
      env: Object.fromEntries(
        (step.env ?? []).map((name) => [name, Object.hasOwn(env, name) && env[name] !== undefined ? env[name]! : null]),
      ),
      files: [...readInputs(root, step.inputs ?? []), ...readOutputs(root, earlier.flatMap((s) => s.outputs ?? []))],
      outputs: step.outputs ?? [],
      deps: step.deps ?? null,
    });
  }

  function hasKey(step: Step, key: string): boolean {
    try {
      return keyOf(step) === key;
    } catch {
      return false; // One of the inputs is gone.
    }
  }

  const actionController = new AbortController();

  async function runAction(step: Step, startKey: string): Promise<'ran'> {
    const { outputs = [], settings = {} } = step;
    clearStep(step);
    const forbidden = forbiddenOf(step);
    const otherDeps = steps
      .filter((other) => other !== step && !before.get(step.name)!.has(other.name) && other.deps !== undefined)
      .map((other) => other.deps!);
    const depsSnap =
      step.cache !== false && step.deps !== undefined
        ? snapshotForDeps(root, [...forbidden, step.deps, ...otherDeps], cacheDir)
        : null;
    const ownEnv = (step.env ?? [])
      .filter((name) => Object.hasOwn(env, name) && env[name] !== undefined)
      .map((name) => [name, env[name]]);
    await actions[step.action].run({
      root,
      settings: structuredClone(settings),
      env: Object.fromEntries(ownEnv),
      signal: actionController.signal,
    });
    const missing = missingOutputs(root, outputs);
    if (missing.length > 0) throw new Error(`The action did not write ${missing.join(', ')}`);

    const extraDeps = step.deps !== undefined ? readDeps(root, step.deps, forbidden) : EMPTY_DEPS;

    // When something has changed in the meantime, nobody knows what the outputs were made from.
    if (step.cache !== false && hasKey(step, startKey) && (!depsSnap || !depsChangedSince(depsSnap, extraDeps))) {
      cache.write(startKey, root, readOutputs(root, outputs), extraDeps, maxBytes);
    }
    return 'ran';
  }

  const results = new Map<string, StepResult>();
  const waiting = new Set<Step>();
  const needRun = new Set<Step>();
  for (const step of steps) {
    if (selected.has(step.name)) waiting.add(step);
    else results.set(step.name, { name: step.name, status: 'skipped' });
  }

  const poolRunning = new Map<string, number>();
  let running = 0;
  let aborted = false;

  await new Promise<void>((resolve) => {
    const abortRemaining = () => {
      if (!aborted) {
        aborted = true;
        actionController.abort(signal?.reason);
      }
      for (const step of steps) {
        if (waiting.delete(step) || needRun.delete(step)) {
          results.set(step.name, { name: step.name, status: 'skipped' });
        }
      }
      if (running === 0) resolve();
    };

    const onAbort = () => abortRemaining();
    signal?.addEventListener('abort', onAbort, { once: true });

    const finishPromise = () => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };

    function probeReady(step: Step): { status: 'cached' | 'failed' } | { status: 'miss'; key: string } {
      try {
        const key = keyOf(step);
        const stored = step.cache === false ? null : cache.read(key, root, forbiddenOf(step));
        if (stored) {
          putBack(root, step.outputs ?? [], stored);
          results.set(step.name, { name: step.name, status: 'cached' });
          return { status: 'cached' };
        }
        return { status: 'miss', key };
      } catch (error) {
        clearStep(step);
        results.set(step.name, { name: step.name, status: 'failed', error: error instanceof Error ? error.message : String(error) });
        return { status: 'failed' };
      }
    }

    /** Resolves skips, missing inputs and cache hits right away, then fills free action slots from the top. */
    function startMore(): void {
      const freshKeys = new Map<Step, string>();
      let progressed = true;
      while (progressed) {
        progressed = false;
        if (aborted || signal?.aborted) {
          abortRemaining();
          if (running === 0) finishPromise();
          return;
        }

        let readyChanged = true;
        while (readyChanged) {
          readyChanged = false;
          for (const step of steps) {
            if (!waiting.has(step)) continue;
            const earlier = [...before.get(step.name)!].map((other) => results.get(other)?.status);
            if (earlier.includes('failed') || earlier.includes('skipped')) {
              waiting.delete(step);
              clearStep(step);
              results.set(step.name, { name: step.name, status: 'skipped' });
              readyChanged = true;
            } else if (!earlier.includes(undefined)) {
              waiting.delete(step);
              const probed = probeReady(step);
              if (probed.status === 'miss') {
                needRun.add(step);
                freshKeys.set(step, probed.key);
              } else {
                readyChanged = true;
              }
            }
          }
        }

        for (const step of steps) {
          if (aborted || signal?.aborted) {
            abortRemaining();
            if (running === 0) finishPromise();
            return;
          }
          if (running >= jobs) break;
          if (!needRun.has(step)) continue;
          if (step.pool !== undefined && (poolRunning.get(step.pool) ?? 0) >= poolLimits[step.pool]) continue;

          let startKey = freshKeys.get(step);
          if (startKey === undefined) {
            // Re-check inputs and cache against current files after waiting for a slot.
            needRun.delete(step);
            const probed = probeReady(step);
            if (probed.status !== 'miss') {
              progressed = true;
              break;
            }
            startKey = probed.key;
          } else {
            needRun.delete(step);
            freshKeys.delete(step);
          }

          running += 1;
          if (step.pool !== undefined) poolRunning.set(step.pool, (poolRunning.get(step.pool) ?? 0) + 1);
          runAction(step, startKey)
            .then(
              (status) => results.set(step.name, { name: step.name, status }),
              (error) => {
                clearStep(step);
                results.set(step.name, { name: step.name, status: 'failed', error: error instanceof Error ? error.message : String(error) });
              },
            )
            .then(() => {
              running -= 1;
              if (step.pool !== undefined) poolRunning.set(step.pool, poolRunning.get(step.pool)! - 1);
              startMore();
            });
        }
      }

      if (running === 0 && waiting.size === 0 && needRun.size === 0) finishPromise();
    }

    startMore();
  });

  const all = steps.map(({ name }) => results.get(name)!);
  return { ok: !aborted && all.every(({ status }) => status !== 'failed'), aborted, steps: all };
}
