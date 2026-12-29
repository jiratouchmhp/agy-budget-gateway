import path from 'node:path';
import type { Action, ActionContext } from './actions.ts';
import { Cache, computeBaseKey, type BaseInputItem } from './cache.ts';
import {
  checkConfig,
  computeAncestorIndices,
  ConfigError,
  type Config,
  type Problem,
  type Step,
} from './config.ts';
import {
  collectInputFiles,
  collectOutputs,
  compareStrings,
  depsChangedSinceSnapshot,
  normalizeRelPath,
  parseAndValidateDeps,
  resolveCanonicalRoot,
  safeRemoveNoFollow,
  snapshotWorkspaceForDeps,
  type CollectedOutputs,
  type NormalizedPath,
  type ParsedDeps,
  type WorkspaceSnapshot,
} from './paths.ts';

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

interface QueueEntry {
  cancelled: boolean;
  start: () => void;
}

interface ProjectQueue {
  running: boolean;
  waiters: QueueEntry[];
}

const projectQueues = new Map<string, ProjectQueue>();

function acquireProjectQueue(queueKey: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  let queue = projectQueues.get(queueKey);
  if (!queue) {
    queue = { running: false, waiters: [] };
    projectQueues.set(queueKey, queue);
  }
  if (!queue.running) {
    queue.running = true;
    return Promise.resolve(true);
  }
  const activeQueue = queue;
  return new Promise<boolean>((resolve) => {
    const entry: QueueEntry = {
      cancelled: false,
      start: () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(true);
      },
    };
    const onAbort = () => {
      if (entry.cancelled) return;
      entry.cancelled = true;
      const idx = activeQueue.waiters.indexOf(entry);
      if (idx !== -1) activeQueue.waiters.splice(idx, 1);
      if (!activeQueue.running && activeQueue.waiters.length === 0) {
        projectQueues.delete(queueKey);
      }
      resolve(false);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    activeQueue.waiters.push(entry);
  });
}

function releaseProjectQueue(queueKey: string): void {
  const queue = projectQueues.get(queueKey);
  if (!queue) return;
  while (queue.waiters.length > 0) {
    const next = queue.waiters.shift()!;
    if (!next.cancelled) {
      next.start();
      return;
    }
  }
  queue.running = false;
  projectQueues.delete(queueKey);
}

function snapshotEnv(env: Record<string, string | undefined> | undefined): Record<string, string | undefined> {
  const copy: Record<string, string | undefined> = Object.create(null);
  if (!env) return copy;
  for (const key of Object.keys(env)) {
    copy[key] = env[key];
  }
  return copy;
}

interface PreparedStep {
  index: number;
  step: Step;
  inputs: NormalizedPath[];
  outputs: NormalizedPath[];
  outputCanonicals: string[];
  deps: NormalizedPath | null;
  envNames: string[];
  ancestors: number[];
  directDeps: number[];
  dependents: number[];
  forbiddenOutputs: string[];
  depsSnapshotSkipRels: string[];
}

function makeStepEnv(
  envNames: string[],
  envSnapshot: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const name of envNames) {
    const val = Object.hasOwn(envSnapshot, name) ? envSnapshot[name] : undefined;
    if (val !== undefined) out[name] = val;
  }
  return out;
}

function compareBaseInputItems(a: BaseInputItem, b: BaseInputItem): number {
  const pathCmp = compareStrings(a[1], b[1]);
  if (pathCmp !== 0) return pathCmp;
  return compareStrings(a[0], b[0]);
}

function computeStepBaseKey(
  canonicalRoot: string,
  prepared: PreparedStep,
  allPrepared: PreparedStep[],
  action: Action,
  envSnapshot: Record<string, string | undefined>,
): { baseKey: string; actionVersion: number } {
  const itemMap = new Map<string, BaseInputItem>();

  const declared = collectInputFiles(canonicalRoot, prepared.inputs);
  for (const entry of declared.values()) {
    itemMap.set(`f\0${entry.rel}`, ['f', entry.rel, entry.sha256, entry.executable]);
  }

  for (const ancIdx of prepared.ancestors) {
    const ancOutputs = allPrepared[ancIdx].outputs;
    if (ancOutputs.length === 0) continue;
    const collected = collectOutputs(canonicalRoot, ancOutputs, true);
    for (const f of collected.files) {
      itemMap.set(`f\0${f.rel}`, ['f', f.rel, f.sha256!, f.executable]);
    }
    for (const s of collected.symlinks) {
      itemMap.set(`l\0${s.rel}`, ['l', s.rel, s.target]);
    }
  }

  const inputs = [...itemMap.values()].sort(compareBaseInputItems);
  const env: [string, string | null][] = prepared.envNames.map((name) => {
    const val = Object.hasOwn(envSnapshot, name) ? envSnapshot[name] : undefined;
    return [name, val === undefined ? null : val];
  });

  const actionVersion = action.version;
  const baseKey = computeBaseKey({
    actionName: prepared.step.action,
    actionVersion,
    settings: prepared.step.settings ?? {},
    env,
    inputs,
    outputs: prepared.outputCanonicals,
    deps: prepared.deps ? prepared.deps.rel : null,
  });
  return { baseKey, actionVersion };
}

function removeStepArtifacts(canonicalRoot: string, prepared: PreparedStep): void {
  for (const out of prepared.outputs) {
    safeRemoveNoFollow(canonicalRoot, out.rel);
  }
  if (prepared.deps) {
    safeRemoveNoFollow(canonicalRoot, prepared.deps.rel);
  }
}

export async function build(options: BuildOptions): Promise<BuildResult> {
  const root = options.root;
  const config = structuredClone(options.config);
  const actions = options.actions;
  const cacheDir = options.cacheDir === undefined ? path.join(root, '.cache') : options.cacheDir;
  const envSnapshot = snapshotEnv(options.env);
  const jobs = Math.max(1, options.jobs ?? 4);
  const maxBytes = options.maxBytes;
  const only = options.only === undefined ? undefined : [...options.only];
  const signal = options.signal;

  const abortedResult = (): BuildResult => ({
    ok: false,
    aborted: true,
    steps: config.steps.map((s) => ({ name: s.name, status: 'skipped' })),
  });

  if (signal?.aborted) return abortedResult();

  const queueKey = resolveCanonicalRoot(root);
  const acquired = await acquireProjectQueue(queueKey, signal);
  if (!acquired) return abortedResult();

  try {
    if (signal?.aborted) return abortedResult();

    const problems: Problem[] = checkConfig(config, actions);
    const stepNames = new Set(config.steps.map((s) => s.name));
    if (only !== undefined) {
      const seenMissing = new Set<string>();
      for (const name of only) {
        if (!stepNames.has(name) && !seenMissing.has(name)) {
          seenMissing.add(name);
          problems.push({ step: name, code: 'unknown-step' });
        }
      }
    }
    if (problems.length > 0) throw new ConfigError(problems);

    const steps = config.steps;
    const pools = config.pools ?? {};
    const indexByName = new Map<string, number>();
    for (let i = 0; i < steps.length; i++) indexByName.set(steps[i].name, i);

    const ancestorsByIndex = computeAncestorIndices(steps);
    const dependentsByIndex: number[][] = steps.map(() => []);
    const directDepsByIndex: number[][] = steps.map(() => []);
    for (let i = 0; i < steps.length; i++) {
      const seen = new Set<number>();
      for (const depName of steps[i].after ?? []) {
        const depIdx = indexByName.get(depName)!;
        if (seen.has(depIdx)) continue;
        seen.add(depIdx);
        directDepsByIndex[i].push(depIdx);
        dependentsByIndex[depIdx].push(i);
      }
    }

    const prepared: PreparedStep[] = steps.map((step, index) => {
      const inputs = (step.inputs ?? []).map((p) => normalizeRelPath(p, false)!);
      const outputs = (step.outputs ?? []).map((p) => normalizeRelPath(p, false)!);
      const outputCanonicals = [...new Set(outputs.map((o) => o.canonical))].sort(compareStrings);
      const deps = step.deps === undefined ? null : normalizeRelPath(step.deps, true)!;
      const envNames = [...new Set(step.env ?? [])].sort(compareStrings);
      const ancestors = [...ancestorsByIndex[index]].sort((a, b) => a - b);
      return {
        index,
        step,
        inputs,
        outputs,
        outputCanonicals,
        deps,
        envNames,
        ancestors,
        directDeps: directDepsByIndex[index],
        dependents: dependentsByIndex[index],
        forbiddenOutputs: [],
        depsSnapshotSkipRels: [],
      };
    });

    for (let i = 0; i < prepared.length; i++) {
      const ancSet = ancestorsByIndex[i];
      const forbidden: string[] = [];
      for (let j = 0; j < prepared.length; j++) {
        if (j !== i && ancSet.has(j)) continue;
        for (const out of prepared[j].outputs) forbidden.push(out.rel);
      }
      prepared[i].forbiddenOutputs = forbidden;
      prepared[i].depsSnapshotSkipRels = prepared[i].deps
        ? [...forbidden, prepared[i].deps!.rel]
        : forbidden;
    }

    const selected = new Set<number>();
    if (only === undefined) {
      for (let i = 0; i < steps.length; i++) selected.add(i);
    } else {
      for (const name of only) {
        const idx = indexByName.get(name)!;
        selected.add(idx);
        for (const anc of ancestorsByIndex[idx]) selected.add(anc);
      }
    }

    const results: (StepResult | undefined)[] = steps.map((s, i) =>
      selected.has(i) ? undefined : { name: s.name, status: 'skipped' },
    );

    if (selected.size === 0) {
      if (signal?.aborted) return abortedResult();
      return { ok: true, steps: results as StepResult[] };
    }

    const canonicalRoot = resolveCanonicalRoot(root);
    const cache = new Cache(cacheDir);
    const cacheDirPaths = [...new Set([path.resolve(cacheDir), resolveCanonicalRoot(cacheDir)])].filter(
      (p) => p !== canonicalRoot,
    );

    type StepPhase = 'pending' | 'ready' | 'checking' | 'waiting' | 'rechecking' | 'running' | 'done';
    const phase: StepPhase[] = steps.map((_, i) => (selected.has(i) ? 'pending' : 'done'));
    const remainingDeps = prepared.map((p) => p.directDeps.filter((d) => selected.has(d)).length);
    const readyQueue: number[] = [];
    const waitingQueue: number[] = [];
    const poolRunning = new Map<string, number>();

    let runningJobs = 0;
    let activeSlots = 0;
    let drainingReady = false;
    let doneCount = 0;
    let anyFailed = false;
    let sawAbort = Boolean(signal?.aborted);
    let fatalError: unknown = null;

    const isAborted = (): boolean => {
      if (signal?.aborted) sawAbort = true;
      return sawAbort;
    };

    const insertSorted = (arr: number[], value: number): void => {
      let lo = 0;
      let hi = arr.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (arr[mid] < value) lo = mid + 1;
        else hi = mid;
      }
      arr.splice(lo, 0, value);
    };

    const markDone = (idx: number, res: StepResult): void => {
      if (phase[idx] === 'done') return;
      phase[idx] = 'done';
      results[idx] = res;
      doneCount++;
      if (res.status === 'failed') anyFailed = true;
    };

    const skipDependentsOfFailed = (failedIdx: number): void => {
      const stack = [...prepared[failedIdx].dependents];
      while (stack.length > 0) {
        const depIdx = stack.pop()!;
        if (!selected.has(depIdx) || phase[depIdx] === 'done') continue;
        // Once signal aborts, leave outputs and deps files of unstarted steps alone.
        if (!isAborted()) {
          removeStepArtifacts(canonicalRoot, prepared[depIdx]);
        }
        markDone(depIdx, { name: steps[depIdx].name, status: 'skipped' });
        for (const next of prepared[depIdx].dependents) stack.push(next);
      }
    };

    const unlockDependents = (okIdx: number): void => {
      if (isAborted()) return;
      for (const depIdx of prepared[okIdx].dependents) {
        if (!selected.has(depIdx) || phase[depIdx] !== 'pending') continue;
        remainingDeps[depIdx]--;
        if (remainingDeps[depIdx] === 0) {
          phase[depIdx] = 'ready';
          insertSorted(readyQueue, depIdx);
        }
      }
    };

    type CheckOutcome =
      | { kind: 'aborted' }
      | { kind: 'error'; error: unknown }
      | { kind: 'hit' }
      | { kind: 'miss'; baseKey: string; actionVersion: number };

    const checkInputsAndCache = async (p: PreparedStep): Promise<CheckOutcome> => {
      if (isAborted()) return { kind: 'aborted' };
      const action = actions[p.step.action];
      const useCache = p.step.cache !== false;

      if (!useCache || !cache.exists()) {
        try {
          const { baseKey, actionVersion } = computeStepBaseKey(canonicalRoot, p, prepared, action, envSnapshot);
          return isAborted() ? { kind: 'aborted' } : { kind: 'miss', baseKey, actionVersion };
        } catch (error) {
          return { kind: 'error', error };
        }
      }

      const locked = await cache.runLocked<CheckOutcome>(() => {
        if (isAborted()) return { kind: 'aborted' };
        let baseKey: string;
        let actionVersion: number;
        try {
          const state = computeStepBaseKey(canonicalRoot, p, prepared, action, envSnapshot);
          baseKey = state.baseKey;
          actionVersion = state.actionVersion;
        } catch (error) {
          return { kind: 'error', error };
        }
        try {
          const hit = cache.lookupAndRestoreSync(
            canonicalRoot,
            baseKey,
            p.deps !== null,
            p.outputs,
            p.forbiddenOutputs,
          );
          return hit ? { kind: 'hit' } : { kind: 'miss', baseKey, actionVersion };
        } catch (error) {
          return { kind: 'error', error };
        }
      }, signal);

      if (!locked.acquired) return { kind: 'aborted' };
      return locked.value;
    };

    let resolveBuild!: () => void;
    let rejectBuild!: (err: unknown) => void;
    const finished = new Promise<void>((resolve, reject) => {
      resolveBuild = resolve;
      rejectBuild = reject;
    });
    let settled = false;

    const maybeFinish = (): void => {
      if (settled) return;
      if (fatalError !== null) {
        if (!drainingReady && activeSlots === 0) {
          settled = true;
          rejectBuild(fatalError);
        }
        return;
      }
      if (isAborted()) {
        readyQueue.length = 0;
        waitingQueue.length = 0;
        if (!drainingReady && activeSlots === 0) {
          settled = true;
          resolveBuild();
        }
        return;
      }
      if (doneCount === selected.size && !drainingReady && activeSlots === 0) {
        settled = true;
        resolveBuild();
      }
    };

    const failStep = (idx: number, error: unknown): void => {
      try {
        removeStepArtifacts(canonicalRoot, prepared[idx]);
      } catch (rmErr) {
        fatalError = fatalError ?? rmErr;
      }
      markDone(idx, { name: steps[idx].name, status: 'failed', error: String(error) });
      skipDependentsOfFailed(idx);
    };

    const releaseSlot = (idx: number): void => {
      runningJobs--;
      activeSlots--;
      const poolName = prepared[idx].step.pool;
      if (poolName !== undefined) {
        const cur = poolRunning.get(poolName) ?? 1;
        if (cur <= 1) poolRunning.delete(poolName);
        else poolRunning.set(poolName, cur - 1);
      }
    };

    const recheckAndRun = async (idx: number): Promise<void> => {
      const p = prepared[idx];
      const action = actions[p.step.action];
      let slotReleased = false;
      const freeSlot = (): void => {
        if (!slotReleased) {
          slotReleased = true;
          releaseSlot(idx);
        }
      };

      try {
        let preBaseKey = '';
        let preActionVersion = action.version;

        // Re-check inputs and cache against current files on disk before running the action.
        while (true) {
          if (isAborted() || fatalError !== null) {
            markDone(idx, { name: p.step.name, status: 'skipped' });
            return;
          }
          const outcome = await checkInputsAndCache(p);
          if (outcome.kind === 'error') {
            failStep(idx, outcome.error);
            return;
          }
          if (outcome.kind === 'hit') {
            markDone(idx, { name: p.step.name, status: 'cached' });
            unlockDependents(idx);
            return;
          }
          if (outcome.kind === 'aborted' || isAborted() || fatalError !== null) {
            markDone(idx, { name: p.step.name, status: 'skipped' });
            return;
          }
          // Confirm state synchronously with no await before removing outputs and invoking the action.
          try {
            const fresh = computeStepBaseKey(canonicalRoot, p, prepared, action, envSnapshot);
            if (p.step.cache !== false && cache.exists() && fresh.baseKey !== outcome.baseKey) {
              continue;
            }
            preBaseKey = fresh.baseKey;
            preActionVersion = fresh.actionVersion;
            break;
          } catch (error) {
            failStep(idx, error);
            return;
          }
        }

        if (isAborted() || fatalError !== null) {
          markDone(idx, { name: p.step.name, status: 'skipped' });
          return;
        }

        phase[idx] = 'running';
        removeStepArtifacts(canonicalRoot, p);

        const depsSnapshot: WorkspaceSnapshot | null =
          p.step.cache !== false && p.deps !== null
            ? snapshotWorkspaceForDeps(canonicalRoot, p.depsSnapshotSkipRels, cacheDirPaths)
            : null;

        const ctx: ActionContext = {
          root,
          settings: structuredClone(p.step.settings ?? {}),
          env: makeStepEnv(p.envNames, envSnapshot),
          ...(signal ? { signal } : {}),
        };

        try {
          await action.run(ctx);
        } catch (error) {
          failStep(idx, error);
          return;
        }

        let collected: CollectedOutputs;
        let parsedDeps: ParsedDeps | null = null;
        try {
          collected = collectOutputs(canonicalRoot, p.outputs, false);
          if (p.deps !== null) {
            parsedDeps = parseAndValidateDeps(canonicalRoot, p.deps.rel, p.forbiddenOutputs);
          }
        } catch (error) {
          failStep(idx, error);
          return;
        }

        if (p.step.cache !== false) {
          let changed = false;
          try {
            const post = computeStepBaseKey(canonicalRoot, p, prepared, action, envSnapshot);
            if (post.baseKey !== preBaseKey || post.actionVersion !== preActionVersion) {
              changed = true;
            }
          } catch {
            changed = true;
          }
          if (!changed && depsSnapshot && parsedDeps) {
            if (depsChangedSinceSnapshot(canonicalRoot, depsSnapshot, parsedDeps)) {
              changed = true;
            }
          }

          if (!changed) {
            const staged = cache.stageResult(
              canonicalRoot,
              preBaseKey,
              p.outputs,
              collected,
              parsedDeps,
              maxBytes,
            );
            if (staged) {
              try {
                // Already-running actions that succeed still store their result even after abort.
                await cache.runLocked(() => {
                  cache.commitStagedSync(staged, maxBytes);
                });
              } catch (err) {
                cache.discardStaged(staged);
                throw err;
              }
            }
          }
        }

        markDone(idx, { name: p.step.name, status: 'ran' });
        unlockDependents(idx);
      } catch (err) {
        fatalError = fatalError ?? err;
      } finally {
        freeSlot();
        kickScheduler();
      }
    };

    const dispatchWaiting = (): void => {
      if (isAborted() || fatalError !== null || drainingReady) return;
      let i = 0;
      while (i < waitingQueue.length && runningJobs < jobs) {
        const idx = waitingQueue[i];
        const poolName = prepared[idx].step.pool;
        if (poolName !== undefined) {
          const limit = pools[poolName];
          const used = poolRunning.get(poolName) ?? 0;
          if (used >= limit) {
            i++;
            continue;
          }
          poolRunning.set(poolName, used + 1);
        }
        waitingQueue.splice(i, 1);
        runningJobs++;
        activeSlots++;
        phase[idx] = 'rechecking';
        void recheckAndRun(idx);
      }
    };

    const drainReadyQueue = async (): Promise<void> => {
      if (drainingReady) return;
      drainingReady = true;
      try {
        while (readyQueue.length > 0 && !isAborted() && fatalError === null) {
          const idx = readyQueue.shift()!;
          if (phase[idx] !== 'ready') continue;
          phase[idx] = 'checking';
          const outcome = await checkInputsAndCache(prepared[idx]);
          if (outcome.kind === 'error') {
            failStep(idx, outcome.error);
            if (isAborted() || fatalError !== null) break;
          } else if (outcome.kind === 'hit') {
            markDone(idx, { name: steps[idx].name, status: 'cached' });
            unlockDependents(idx);
            if (isAborted() || fatalError !== null) break;
          } else if (outcome.kind === 'aborted' || isAborted() || fatalError !== null) {
            if (phase[idx] === 'checking') {
              markDone(idx, { name: steps[idx].name, status: 'skipped' });
            }
            break;
          } else {
            phase[idx] = 'waiting';
            insertSorted(waitingQueue, idx);
          }
        }
      } catch (err) {
        fatalError = fatalError ?? err;
      } finally {
        drainingReady = false;
        dispatchWaiting();
        maybeFinish();
      }
    };

    const kickScheduler = (): void => {
      if (isAborted() || fatalError !== null) {
        maybeFinish();
        return;
      }
      if (readyQueue.length > 0 && !drainingReady) {
        void drainReadyQueue();
      } else {
        dispatchWaiting();
        maybeFinish();
      }
    };

    const onAbort = (): void => {
      sawAbort = true;
      maybeFinish();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      for (const idx of selected) {
        if (remainingDeps[idx] === 0) {
          phase[idx] = 'ready';
          insertSorted(readyQueue, idx);
        }
      }
      kickScheduler();
      await finished;
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    const finalSteps: StepResult[] = steps.map((s, i) => results[i] ?? { name: s.name, status: 'skipped' });
    const aborted = isAborted();
    const ok = !anyFailed && !aborted;
    return aborted ? { ok, aborted: true, steps: finalSteps } : { ok, steps: finalSteps };
  } finally {
    releaseProjectQueue(queueKey);
  }
}
