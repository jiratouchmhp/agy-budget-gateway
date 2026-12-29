import { PipelineError, wrapPluginError } from './errors.ts';
import { systemScheduler } from './scheduler.ts';
import type {
  Callback,
  ErrorPolicy,
  ImportRecord,
  ItemResult,
  Pipeline,
  PipelineOptions,
  PipelineWarning,
  Plugin,
  PluginContext,
  PluginMode,
  ProcessContext,
  RunOptions,
  RunResult,
  RunStatus,
  Stage,
  StageFailure,
  TimerScheduler,
} from './types.ts';

type HookOutcome =
  | { kind: 'ok'; value: unknown }
  | { kind: 'error'; error: PipelineError }
  | { kind: 'step_timeout'; error: PipelineError }
  | { kind: 'run_timeout'; error: PipelineError }
  | { kind: 'cancelled' };

type WaitOutcome = 'ready' | 'cancelled' | 'run_timeout';

interface ActiveStep {
  plugin: string;
  stage: Stage;
  recordIndex: number | null;
  abortSignal(reason: unknown): void;
  terminate(outcome: HookOutcome, abortReason: unknown): void;
}

interface ActiveWait {
  cancel(reason: 'cancelled' | 'run_timeout'): void;
}

interface PluginEntry {
  plugin: Plugin;
  name: string;
  mode: PluginMode | undefined;
  retries: number;
  retryDelayMs: number;
  concurrency: number | null;
  setup: ((...args: unknown[]) => unknown) | undefined;
  process: (...args: unknown[]) => unknown;
  teardown: ((...args: unknown[]) => unknown) | undefined;
}

interface NormalizedBaseOptions {
  concurrency: number;
  onError: ErrorPolicy;
  stepTimeoutMs: number | null;
  runTimeoutMs: number | null;
  hasTeardownTimeout: boolean;
  teardownTimeoutMs: number | null;
  keyField: string | null;
  scheduler: TimerScheduler;
  onWarning: ((warning: PipelineWarning) => void) | undefined;
}

interface NormalizedRunOptions {
  signal: AbortSignal | undefined;
  concurrency: number;
  onError: ErrorPolicy;
  stepTimeoutMs: number | null;
  runTimeoutMs: number | null;
  teardownTimeoutMs: number | null;
  keyField: string | null;
  onItem: ((item: ItemResult) => void) | undefined;
}

interface PluginGate {
  acquire(): { promise: Promise<WaitOutcome>; cancel(reason: 'cancelled' | 'run_timeout'): void };
  release(): void;
}

function createPluginGate(limit: number): PluginGate {
  let active = 0;
  const waiters: Array<{ settled: boolean; resolve(outcome: WaitOutcome): void }> = [];

  const pump = () => {
    while (active < limit && waiters.length > 0) {
      const next = waiters.shift()!;
      if (next.settled) continue;
      next.settled = true;
      active += 1;
      next.resolve('ready');
    }
  };

  return {
    acquire() {
      if (active < limit) {
        active += 1;
        return { promise: Promise.resolve('ready'), cancel() {} };
      }
      let waiter!: { settled: boolean; resolve(outcome: WaitOutcome): void };
      const promise = new Promise<WaitOutcome>((resolve) => {
        waiter = { settled: false, resolve };
        waiters.push(waiter);
      });
      return {
        promise,
        cancel(reason) {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = waiters.indexOf(waiter);
          if (idx >= 0) waiters.splice(idx, 1);
          waiter.resolve(reason);
        },
      };
    },
    release() {
      active -= 1;
      pump();
    },
  };
}

function invalidConfig(message: string): PipelineError {
  return new PipelineError('INVALID_CONFIG', message);
}

function isPlainRecord(value: unknown): value is ImportRecord {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return typeof (value as { then?: unknown }).then === 'function';
  } catch {
    return false;
  }
}

function validateTimeout(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw invalidConfig(`${field} must be a finite number greater than 0`);
  }
  return value;
}

function validateConcurrency(value: unknown, field = 'concurrency'): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw invalidConfig(`${field} must be an integer >= 1`);
  }
  return value;
}

function validateRetries(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw invalidConfig(`plugin "${name}" retries must be an integer >= 0`);
  }
  return value;
}

function validateRetryDelayMs(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw invalidConfig(`plugin "${name}" retryDelayMs must be a finite number >= 0`);
  }
  return value;
}

function validateKeyField(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidConfig('keyField must be a non-empty string or null');
  }
  return value;
}

function validateOnError(value: unknown): ErrorPolicy {
  if (value !== 'stop' && value !== 'continue') {
    throw invalidConfig("onError must be 'stop' or 'continue'");
  }
  return value;
}

function validatePlugins(plugins: unknown): PluginEntry[] {
  if (!Array.isArray(plugins)) {
    throw invalidConfig('plugins must be an array');
  }
  const seen = new Set<string>();
  const copy: PluginEntry[] = [];
  for (let i = 0; i < plugins.length; i++) {
    const plugin = plugins[i] as Record<string, unknown> | null | undefined;
    if (typeof plugin !== 'object' || plugin === null || Array.isArray(plugin)) {
      throw invalidConfig(`plugin at index ${i} must be an object`);
    }
    if (typeof plugin.name !== 'string' || plugin.name.trim() === '') {
      throw invalidConfig(`plugin at index ${i} must have a non-empty name`);
    }
    if (seen.has(plugin.name)) {
      throw invalidConfig(`duplicate plugin name: ${plugin.name}`);
    }
    seen.add(plugin.name);
    if (typeof plugin.process !== 'function') {
      throw invalidConfig(`plugin "${plugin.name}" must define a process function`);
    }
    if (plugin.setup !== undefined && typeof plugin.setup !== 'function') {
      throw invalidConfig(`plugin "${plugin.name}" setup must be a function`);
    }
    if (plugin.teardown !== undefined && typeof plugin.teardown !== 'function') {
      throw invalidConfig(`plugin "${plugin.name}" teardown must be a function`);
    }
    if (plugin.mode !== undefined && plugin.mode !== 'callback' && plugin.mode !== 'async') {
      throw invalidConfig(`plugin "${plugin.name}" mode must be 'callback' or 'async'`);
    }
    const retries = plugin.retries === undefined ? 0 : validateRetries(plugin.retries, plugin.name);
    const retryDelayMs =
      plugin.retryDelayMs === undefined
        ? 0
        : validateRetryDelayMs(plugin.retryDelayMs, plugin.name);
    const concurrency =
      plugin.concurrency === undefined
        ? null
        : validateConcurrency(plugin.concurrency, `plugin "${plugin.name}" concurrency`);

    copy.push({
      plugin: plugins[i] as Plugin,
      name: plugin.name,
      mode: plugin.mode as PluginMode | undefined,
      retries,
      retryDelayMs,
      concurrency,
      setup: plugin.setup as ((...args: unknown[]) => unknown) | undefined,
      process: plugin.process as (...args: unknown[]) => unknown,
      teardown: plugin.teardown as ((...args: unknown[]) => unknown) | undefined,
    });
  }
  return copy;
}

function validateBaseOptions(options: unknown): NormalizedBaseOptions {
  if (
    options !== undefined &&
    (typeof options !== 'object' || options === null || Array.isArray(options))
  ) {
    throw invalidConfig('options must be an object');
  }
  const raw = (options ?? {}) as Record<string, unknown>;
  const concurrency = raw.concurrency === undefined ? 1 : validateConcurrency(raw.concurrency);
  const onError = raw.onError === undefined ? 'stop' : validateOnError(raw.onError);
  const stepTimeoutMs = validateTimeout(raw.stepTimeoutMs, 'stepTimeoutMs');
  const runTimeoutMs = validateTimeout(raw.runTimeoutMs, 'runTimeoutMs');
  const hasTeardownTimeout = raw.teardownTimeoutMs !== undefined;
  const teardownTimeoutMs = validateTimeout(raw.teardownTimeoutMs, 'teardownTimeoutMs');
  const keyField = validateKeyField(raw.keyField);

  let scheduler = systemScheduler;
  if (raw.scheduler !== undefined) {
    const candidate = raw.scheduler as Record<string, unknown> | null;
    if (
      typeof candidate !== 'object' ||
      candidate === null ||
      typeof candidate.now !== 'function' ||
      typeof candidate.setTimeout !== 'function' ||
      typeof candidate.clearTimeout !== 'function'
    ) {
      throw invalidConfig('scheduler must provide now, setTimeout, and clearTimeout');
    }
    scheduler = raw.scheduler as TimerScheduler;
  }

  let onWarning: ((warning: PipelineWarning) => void) | undefined;
  if (raw.onWarning !== undefined) {
    if (typeof raw.onWarning !== 'function') {
      throw invalidConfig('onWarning must be a function');
    }
    onWarning = raw.onWarning as (warning: PipelineWarning) => void;
  }

  return {
    concurrency,
    onError,
    stepTimeoutMs,
    runTimeoutMs,
    hasTeardownTimeout,
    teardownTimeoutMs,
    keyField,
    scheduler,
    onWarning,
  };
}

function validateRunOptions(base: NormalizedBaseOptions, options: unknown): NormalizedRunOptions {
  if (
    options !== undefined &&
    (typeof options !== 'object' || options === null || Array.isArray(options))
  ) {
    throw invalidConfig('run options must be an object');
  }
  const raw = (options ?? {}) as Record<string, unknown>;
  const concurrency =
    raw.concurrency === undefined ? base.concurrency : validateConcurrency(raw.concurrency);
  const onError = raw.onError === undefined ? base.onError : validateOnError(raw.onError);
  const stepTimeoutMs =
    raw.stepTimeoutMs === undefined
      ? base.stepTimeoutMs
      : validateTimeout(raw.stepTimeoutMs, 'stepTimeoutMs');
  const runTimeoutMs =
    raw.runTimeoutMs === undefined
      ? base.runTimeoutMs
      : validateTimeout(raw.runTimeoutMs, 'runTimeoutMs');
  const teardownTimeoutMs =
    raw.teardownTimeoutMs !== undefined
      ? validateTimeout(raw.teardownTimeoutMs, 'teardownTimeoutMs')
      : base.hasTeardownTimeout
        ? base.teardownTimeoutMs
        : stepTimeoutMs;
  const keyField = raw.keyField === undefined ? base.keyField : validateKeyField(raw.keyField);

  let signal: AbortSignal | undefined;
  if (raw.signal !== undefined) {
    const candidate = raw.signal as Record<string, unknown> | null;
    if (
      typeof candidate !== 'object' ||
      candidate === null ||
      typeof candidate.aborted !== 'boolean' ||
      typeof candidate.addEventListener !== 'function' ||
      typeof candidate.removeEventListener !== 'function'
    ) {
      throw invalidConfig('signal must be an AbortSignal');
    }
    signal = raw.signal as AbortSignal;
  }

  let onItem: ((item: ItemResult) => void) | undefined;
  if (raw.onItem !== undefined) {
    if (typeof raw.onItem !== 'function') {
      throw invalidConfig('onItem must be a function');
    }
    onItem = raw.onItem as (item: ItemResult) => void;
  }

  return {
    signal,
    concurrency,
    onError,
    stepTimeoutMs,
    runTimeoutMs,
    teardownTimeoutMs,
    keyField,
    onItem,
  };
}

function isCallbackHook(
  mode: PluginMode | undefined,
  stage: Stage,
  fn: (...args: unknown[]) => unknown,
): boolean {
  if (mode === 'callback') return true;
  if (mode === 'async') return false;
  if (fn.constructor?.name === 'AsyncFunction') return false;
  return fn.length >= (stage === 'process' ? 3 : 2);
}

function extractKey(record: unknown, keyField: string | null): string | null {
  if (keyField === null || typeof record !== 'object' || record === null) return null;
  if (!Object.hasOwn(record, keyField)) return null;
  const value = (record as Record<string, unknown>)[keyField];
  return typeof value === 'string' && value !== '' ? value : null;
}

export function createPipeline(plugins: Plugin[], options?: PipelineOptions): Pipeline {
  const pluginList = validatePlugins(plugins);
  const base = validateBaseOptions(options);
  let runCounter = 0;

  const run = async (records: ImportRecord[], runOptions?: RunOptions): Promise<RunResult> => {
    if (!Array.isArray(records)) {
      throw invalidConfig('records must be an array');
    }
    const cfg = validateRunOptions(base, runOptions);
    const inputRecords = [...records];
    const runId = `run-${++runCounter}`;
    const scheduler = base.scheduler;

    if (cfg.signal?.aborted) {
      return {
        runId,
        status: 'cancelled',
        items: inputRecords.map((_, index) => ({
          index,
          status: 'cancelled',
          record: null,
        })),
        setupError: null,
        teardownErrors: [],
        warnings: [],
      };
    }

    const recordKeys = inputRecords.map((rec) => extractKey(rec, cfg.keyField));
    const inputClones = inputRecords.map((rec) => {
      try {
        return { ok: true as const, record: structuredClone(rec) };
      } catch (error) {
        return { ok: false as const, error };
      }
    });
    const pluginStates = pluginList.map<Record<string, unknown>>(() => ({}));
    const pluginGates = pluginList.map((entry) =>
      entry.concurrency !== null ? createPluginGate(entry.concurrency) : null,
    );
    const setUpIndices: number[] = [];
    const items: Array<ItemResult | undefined> = new Array(inputRecords.length).fill(undefined);
    const inFlightPlugin = new Map<number, string>();
    const activeSteps = new Set<ActiveStep>();
    const activeWaits = new Set<ActiveWait>();
    const warnings: PipelineWarning[] = [];
    const teardownErrors: StageFailure[] = [];

    let setupError: StageFailure | null = null;
    let hardStop: 'cancelled' | 'timed_out' | null = null;
    let stopRequested = false;
    let phase: Stage = 'setup';
    let inTeardown = false;
    let runResolved = false;
    let runTimer: unknown = null;
    let hasRunTimer = false;
    let runDeadline: number | null = null;
    let externalListenerAttached = false;

    let nextEmitIndex = 0;
    let flushingItems = false;

    const flushOnItem = () => {
      if (!cfg.onItem || flushingItems) return;
      flushingItems = true;
      try {
        while (nextEmitIndex < inputRecords.length && items[nextEmitIndex] !== undefined) {
          const idx = nextEmitIndex++;
          const item = items[idx]!;
          const copy: ItemResult =
            item.record !== null ? { ...item, record: structuredClone(item.record) } : { ...item };
          cfg.onItem(copy);
        }
      } finally {
        flushingItems = false;
      }
    };

    const finalizeItem = (index: number, item: ItemResult) => {
      if (items[index] !== undefined) return;
      items[index] = item;
      flushOnItem();
    };

    const recordWarning = (warning: PipelineWarning) => {
      if (!runResolved) warnings.push(warning);
      if (base.onWarning) base.onWarning(warning);
    };

    const clearRunGuards = () => {
      if (hasRunTimer) {
        scheduler.clearTimeout(runTimer);
        hasRunTimer = false;
        runTimer = null;
      }
      if (cfg.signal && externalListenerAttached) {
        cfg.signal.removeEventListener('abort', onExternalAbort);
        externalListenerAttached = false;
      }
    };

    const cancelAllWaits = (reason: 'cancelled' | 'run_timeout') => {
      for (const wait of [...activeWaits]) {
        wait.cancel(reason);
      }
    };

    const triggerHardStop = (kind: 'cancelled' | 'timed_out') => {
      if (hardStop !== null || inTeardown) return;
      hardStop = kind;
      const stopPhase = phase;
      clearRunGuards();

      for (let i = 0; i < inputRecords.length; i++) {
        if (items[i] !== undefined) continue;
        if (kind === 'cancelled') {
          items[i] = { index: i, status: 'cancelled', record: null };
        } else {
          const runningPlugin = inFlightPlugin.get(i);
          const err = new PipelineError('RUN_TIMEOUT', `Run timed out after ${cfg.runTimeoutMs}ms`, {
            plugin: runningPlugin,
            stage: stopPhase,
            recordIndex: i,
          });
          items[i] =
            runningPlugin !== undefined
              ? { index: i, status: 'timed_out', record: null, error: err, plugin: runningPlugin }
              : { index: i, status: 'timed_out', record: null, error: err };
        }
      }

      cancelAllWaits(kind === 'cancelled' ? 'cancelled' : 'run_timeout');

      const cancelReason =
        cfg.signal?.reason ?? new PipelineError('CANCELLED', 'Pipeline run cancelled');
      for (const step of [...activeSteps]) {
        if (kind === 'cancelled') {
          step.terminate({ kind: 'cancelled' }, cancelReason);
        } else {
          const err = new PipelineError('RUN_TIMEOUT', `Run timed out after ${cfg.runTimeoutMs}ms`, {
            plugin: step.plugin,
            stage: step.stage,
            recordIndex: step.recordIndex ?? undefined,
          });
          step.terminate({ kind: 'run_timeout', error: err }, err);
        }
      }

      flushOnItem();
    };

    const onExternalAbort = () => {
      triggerHardStop('cancelled');
    };

    const requestStopIfNeeded = (reason: unknown) => {
      if (cfg.onError !== 'stop' || stopRequested || hardStop !== null) return;
      stopRequested = true;
      cancelAllWaits('cancelled');
      for (const step of [...activeSteps]) {
        step.abortSignal(reason);
      }
    };

    const waitRetryDelay = (delayMs: number): Promise<WaitOutcome> => {
      if (hardStop !== null) return Promise.resolve(hardStop === 'timed_out' ? 'run_timeout' : 'cancelled');
      if (stopRequested) return Promise.resolve('cancelled');
      if (delayMs === 0) {
        if (runDeadline !== null && scheduler.now() >= runDeadline) {
          triggerHardStop('timed_out');
          return Promise.resolve('run_timeout');
        }
        return Promise.resolve('ready');
      }
      const targetAt = scheduler.now() + delayMs;
      return new Promise<WaitOutcome>((resolve) => {
        let settled = false;
        let hasTimer = false;
        let handle: unknown = null;

        const finish = (outcome: WaitOutcome) => {
          if (settled) return;
          settled = true;
          if (hasTimer) {
            hasTimer = false;
            scheduler.clearTimeout(handle);
            handle = null;
          }
          activeWaits.delete(waitEntry);
          resolve(outcome);
        };

        const waitEntry: ActiveWait = {
          cancel(reason) {
            finish(reason);
          },
        };
        activeWaits.add(waitEntry);

        hasTimer = true;
        handle = scheduler.setTimeout(() => {
          hasTimer = false;
          handle = null;
          if (settled) return;
          if (runDeadline !== null && (scheduler.now() >= runDeadline || targetAt >= runDeadline)) {
            triggerHardStop('timed_out');
            finish('run_timeout');
            return;
          }
          finish('ready');
        }, delayMs);
      });
    };

    const invokeHook = (
      pluginIndex: number,
      stage: Stage,
      fn: (...args: unknown[]) => unknown,
      record: ImportRecord | undefined,
      recordIndex: number | null,
      attempt: number,
      timeoutMs: number | null,
      allowRunCancel: boolean,
    ): Promise<HookOutcome> => {
      const entry = pluginList[pluginIndex];
      const plugin = entry.plugin;
      const stepController = new AbortController();
      const baseCtx: PluginContext = {
        pluginName: entry.name,
        runId,
        state: pluginStates[pluginIndex],
        signal: stepController.signal,
      };
      const ctx: PluginContext | ProcessContext =
        stage === 'process' ? { ...baseCtx, recordIndex: recordIndex as number, attempt } : baseCtx;
      const errDetails =
        stage === 'process'
          ? { plugin: entry.name, stage, recordIndex: recordIndex as number }
          : { plugin: entry.name, stage };
      const callbackStyle = isCallbackHook(entry.mode, stage, fn);

      return new Promise<HookOutcome>((resolve) => {
        let settledBy: 'none' | 'plugin' | 'pipeline' = 'none';
        let stepTimer: unknown = null;
        let hasStepTimer = false;

        const emitExtra = (isError: boolean, err: unknown) => {
          const reason = settledBy === 'plugin' ? 'duplicate-callback' : 'late-settlement';
          const warning: PipelineWarning = isError
            ? { plugin: entry.name, stage, recordIndex, reason, error: err }
            : { plugin: entry.name, stage, recordIndex, reason };
          recordWarning(warning);
        };

        const cleanup = () => {
          if (hasStepTimer) {
            scheduler.clearTimeout(stepTimer);
            hasStepTimer = false;
            stepTimer = null;
          }
          if (allowRunCancel) {
            activeSteps.delete(activeEntry);
          }
        };

        const settleByPipeline = (outcome: HookOutcome, abortReason: unknown) => {
          if (settledBy !== 'none') return;
          if (!stepController.signal.aborted) {
            stepController.abort(abortReason);
          }
          if (settledBy !== 'none') return;
          settledBy = 'pipeline';
          cleanup();
          resolve(outcome);
        };

        const settleByPluginError = (err: unknown) => {
          if (settledBy !== 'none') {
            emitExtra(true, err);
            return;
          }
          settledBy = 'plugin';
          cleanup();
          resolve({ kind: 'error', error: wrapPluginError(err, errDetails) });
        };

        const settleByPluginValue = (value: unknown) => {
          if (settledBy !== 'none') {
            emitExtra(false, undefined);
            return;
          }
          settledBy = 'plugin';
          cleanup();
          if (stage !== 'process') {
            resolve({ kind: 'ok', value: undefined });
            return;
          }
          if (value === null) {
            resolve({ kind: 'ok', value: null });
            return;
          }
          if (!isPlainRecord(value)) {
            resolve({
              kind: 'error',
              error: wrapPluginError(
                new TypeError(`plugin "${entry.name}" must return a plain record object or null`),
                errDetails,
              ),
            });
            return;
          }
          try {
            const cloned = structuredClone(value);
            resolve({ kind: 'ok', value: cloned });
          } catch (cloneErr) {
            resolve({ kind: 'error', error: wrapPluginError(cloneErr, errDetails) });
          }
        };

        const activeEntry: ActiveStep = {
          plugin: entry.name,
          stage,
          recordIndex,
          abortSignal(reason: unknown) {
            if (!stepController.signal.aborted) {
              stepController.abort(reason);
            }
          },
          terminate: settleByPipeline,
        };

        if (allowRunCancel) {
          activeSteps.add(activeEntry);
        }

        if (timeoutMs !== null) {
          const stepDeadline = scheduler.now() + timeoutMs;
          hasStepTimer = true;
          stepTimer = scheduler.setTimeout(() => {
            hasStepTimer = false;
            stepTimer = null;
            if (settledBy !== 'none') return;
            if (
              allowRunCancel &&
              runDeadline !== null &&
              (scheduler.now() >= runDeadline || stepDeadline >= runDeadline) &&
              hardStop === null
            ) {
              triggerHardStop('timed_out');
              return;
            }
            const err = new PipelineError(
              'STEP_TIMEOUT',
              `Plugin "${entry.name}" ${stage} timed out after ${timeoutMs}ms`,
              errDetails,
            );
            settleByPipeline({ kind: 'step_timeout', error: err }, err);
          }, timeoutMs);
        }

        const callArgs: unknown[] = stage === 'process' ? [record, ctx] : [ctx];

        if (callbackStyle) {
          const done: Callback<unknown> = (err, value) => {
            if (err !== null && err !== undefined) {
              settleByPluginError(err);
            } else {
              settleByPluginValue(value);
            }
          };
          callArgs.push(done);
          try {
            const ret = fn.apply(plugin, callArgs);
            if (isThenable(ret)) {
              ret.then(undefined, () => {});
            }
          } catch (err) {
            settleByPluginError(err);
          }
          return;
        }

        let ret: unknown;
        try {
          ret = fn.apply(plugin, callArgs);
        } catch (err) {
          settleByPluginError(err);
          return;
        }

        if (isThenable(ret)) {
          ret.then(
            (value) => settleByPluginValue(value),
            (err) => settleByPluginError(err),
          );
        } else {
          settleByPluginValue(ret);
        }
      });
    };

    if (cfg.runTimeoutMs !== null) {
      runDeadline = scheduler.now() + cfg.runTimeoutMs;
      hasRunTimer = true;
      runTimer = scheduler.setTimeout(() => {
        hasRunTimer = false;
        runTimer = null;
        triggerHardStop('timed_out');
      }, cfg.runTimeoutMs);
    }

    if (cfg.signal) {
      cfg.signal.addEventListener('abort', onExternalAbort, { once: true });
      externalListenerAttached = true;
    }

    // Phase 1: setup
    phase = 'setup';
    for (let i = 0; i < pluginList.length; i++) {
      if (hardStop !== null) break;
      const entry = pluginList[i];
      if (!entry.setup) {
        setUpIndices.push(i);
        continue;
      }
      const outcome = await invokeHook(
        i,
        'setup',
        entry.setup,
        undefined,
        null,
        1,
        cfg.stepTimeoutMs,
        true,
      );
      if (outcome.kind === 'ok') {
        setUpIndices.push(i);
        if (hardStop !== null) break;
        continue;
      }
      if (outcome.kind === 'run_timeout') {
        setupError = { plugin: entry.name, stage: 'setup', error: outcome.error };
        break;
      }
      if (outcome.kind === 'cancelled') {
        break;
      }
      setupError = { plugin: entry.name, stage: 'setup', error: outcome.error };
      for (let j = 0; j < inputRecords.length; j++) {
        if (items[j] === undefined) {
          items[j] = { index: j, status: 'cancelled', record: null };
        }
      }
      flushOnItem();
      break;
    }

    // Phase 2: process
    if (hardStop === null && setupError === null && inputRecords.length > 0) {
      phase = 'process';
      const started = new Array<boolean>(inputRecords.length).fill(false);
      const activeKeys = new Set<string>();
      let inFlightRecords = 0;

      const pickNextIndex = (): number | null => {
        for (let i = 0; i < inputRecords.length; i++) {
          if (started[i]) continue;
          const key = recordKeys[i];
          if (key !== null && activeKeys.has(key)) continue;
          started[i] = true;
          if (key !== null) activeKeys.add(key);
          return i;
        }
        return null;
      };

      await new Promise<void>((resolveProcess) => {
        let processResolved = false;
        const doneProcess = () => {
          if (processResolved) return;
          processResolved = true;
          resolveProcess();
        };

        const runRecord = async (index: number, key: string | null) => {
          let finalItem: ItemResult | null = null;
          let triggerStopErr: PipelineError | null = null;
          try {
            const snapshot = inputClones[index];
            if (!snapshot.ok) {
              const firstPlugin = pluginList[0]?.name ?? 'pipeline';
              const err = wrapPluginError(snapshot.error, {
                plugin: firstPlugin,
                stage: 'process',
                recordIndex: index,
              });
              finalItem = {
                index,
                status: 'error',
                record: null,
                error: err,
                plugin: firstPlugin,
              };
              triggerStopErr = err;
              return;
            }
            let current: ImportRecord = snapshot.record;

            if (pluginList.length === 0) {
              finalItem = { index, status: 'ok', record: current };
              return;
            }

            for (let p = 0; p < pluginList.length; p++) {
              const entry = pluginList[p];
              const gate = pluginGates[p];
              inFlightPlugin.set(index, entry.name);

              const maxAttempts = 1 + entry.retries;
              let stageSucceeded = false;

              for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                if (items[index] !== undefined || hardStop !== null) {
                  finalItem = null;
                  return;
                }
                if (stopRequested) {
                  finalItem = { index, status: 'cancelled', record: null };
                  return;
                }

                let gateReleased = false;
                const releaseGate = () => {
                  if (gate && !gateReleased) {
                    gateReleased = true;
                    gate.release();
                  }
                };

                if (gate) {
                  const ticket = gate.acquire();
                  const waitEntry: ActiveWait = {
                    cancel(reason) {
                      ticket.cancel(reason);
                    },
                  };
                  activeWaits.add(waitEntry);
                  const waitRes = await ticket.promise;
                  activeWaits.delete(waitEntry);
                  if (waitRes !== 'ready') {
                    gateReleased = true;
                    if (items[index] === undefined) {
                      finalItem =
                        waitRes === 'run_timeout'
                          ? {
                              index,
                              status: 'timed_out',
                              record: null,
                              error: new PipelineError(
                                'RUN_TIMEOUT',
                                `Run timed out after ${cfg.runTimeoutMs}ms`,
                                { plugin: entry.name, stage: 'process', recordIndex: index },
                              ),
                              plugin: entry.name,
                            }
                          : { index, status: 'cancelled', record: null };
                    }
                    return;
                  }
                  if (items[index] !== undefined || hardStop !== null) {
                    releaseGate();
                    finalItem = null;
                    return;
                  }
                  if (stopRequested) {
                    releaseGate();
                    finalItem = { index, status: 'cancelled', record: null };
                    return;
                  }
                }

                let outcome: HookOutcome;
                try {
                  const attemptRecord = structuredClone(current);
                  outcome = await invokeHook(
                    p,
                    'process',
                    entry.process,
                    attemptRecord,
                    index,
                    attempt,
                    cfg.stepTimeoutMs,
                    true,
                  );
                } finally {
                  releaseGate();
                }

                if (items[index] !== undefined) {
                  finalItem = null;
                  return;
                }
                if (outcome.kind === 'cancelled') {
                  finalItem = { index, status: 'cancelled', record: null };
                  return;
                }
                if (outcome.kind === 'run_timeout') {
                  finalItem = {
                    index,
                    status: 'timed_out',
                    record: null,
                    error: outcome.error,
                    plugin: entry.name,
                  };
                  return;
                }
                if (outcome.kind === 'error' || outcome.kind === 'step_timeout') {
                  const canRetry = attempt < maxAttempts && !stopRequested && hardStop === null;
                  if (canRetry) {
                    const delay = entry.retryDelayMs * 2 ** (attempt - 1);
                    const delayRes = await waitRetryDelay(delay);
                    if (delayRes === 'ready') continue;
                    if (items[index] === undefined && delayRes === 'cancelled') {
                      finalItem = { index, status: 'cancelled', record: null };
                    }
                    return;
                  }
                  finalItem = {
                    index,
                    status: outcome.kind === 'step_timeout' ? 'timed_out' : 'error',
                    record: null,
                    error: outcome.error,
                    plugin: entry.name,
                  };
                  triggerStopErr = outcome.error;
                  return;
                }

                // outcome.kind === 'ok'
                if (outcome.value === null) {
                  finalItem = { index, status: 'skipped', record: null };
                  return;
                }
                current = outcome.value as ImportRecord;
                stageSucceeded = true;
                break;
              }

              inFlightPlugin.delete(index);
              if (!stageSucceeded) return;

              if (p === pluginList.length - 1) {
                finalItem = { index, status: 'ok', record: current };
                return;
              }
              if (stopRequested) {
                finalItem = { index, status: 'cancelled', record: null };
                return;
              }
              if (hardStop !== null) {
                finalItem = null;
                return;
              }
            }
          } finally {
            inFlightPlugin.delete(index);
            if (key !== null) activeKeys.delete(key);
            inFlightRecords -= 1;
            if (triggerStopErr !== null) {
              requestStopIfNeeded(triggerStopErr);
            }
            if (finalItem !== null) {
              finalizeItem(index, finalItem);
            }
            pumpRecords();
          }
        };

        let pumping = false;
        const pumpRecords = () => {
          if (pumping) return;
          pumping = true;
          try {
            while (hardStop === null && !stopRequested && inFlightRecords < cfg.concurrency) {
              const idx = pickNextIndex();
              if (idx === null) break;
              inFlightRecords += 1;
              void runRecord(idx, recordKeys[idx]);
            }
            if (inFlightRecords === 0) {
              doneProcess();
            }
          } finally {
            pumping = false;
          }
        };

        pumpRecords();
      });

      for (let i = 0; i < inputRecords.length; i++) {
        if (items[i] === undefined) {
          items[i] = { index: i, status: 'cancelled', record: null };
        }
      }
      flushOnItem();
    } else if (hardStop !== null) {
      flushOnItem();
    }

    // Phase 3: teardown (outside runTimeoutMs and external signal)
    phase = 'teardown';
    inTeardown = true;
    clearRunGuards();

    for (let idx = setUpIndices.length - 1; idx >= 0; idx--) {
      const pluginIndex = setUpIndices[idx];
      const entry = pluginList[pluginIndex];
      if (!entry.teardown) continue;
      const outcome = await invokeHook(
        pluginIndex,
        'teardown',
        entry.teardown,
        undefined,
        null,
        1,
        cfg.teardownTimeoutMs,
        false,
      );
      if (outcome.kind === 'error' || outcome.kind === 'step_timeout') {
        teardownErrors.push({
          plugin: entry.name,
          stage: 'teardown',
          error: outcome.error,
        });
      }
    }

    const finalItems = items as ItemResult[];
    let status: RunStatus;
    if (hardStop === 'cancelled') {
      status = 'cancelled';
    } else if (hardStop === 'timed_out') {
      status = 'timed_out';
    } else if (
      setupError !== null ||
      teardownErrors.length > 0 ||
      finalItems.some((item) => item.status === 'error' || item.status === 'timed_out')
    ) {
      status = 'failed';
    } else {
      status = 'completed';
    }

    runResolved = true;
    return {
      runId,
      status,
      items: finalItems,
      setupError,
      teardownErrors,
      warnings: [...warnings],
    };
  };

  return { run };
}

/**
 * Legacy callback-based import runner kept for backwards compatibility.
 */
export function runImport(
  plugins: Plugin[],
  records: ImportRecord[],
  callback: Callback<ImportRecord[]>,
): void {
  let pipeline: Pipeline;
  try {
    pipeline = createPipeline(plugins);
  } catch (err) {
    callback(err);
    return;
  }

  pipeline.run(records).then(
    (result) => {
      if (result.status === 'completed') {
        const output = result.items
          .filter(
            (item): item is ItemResult & { record: ImportRecord } =>
              item.status === 'ok' && item.record !== null,
          )
          .map((item) => item.record);
        callback(null, output);
        return;
      }
      const firstError =
        result.setupError?.error ??
        result.items.find((item) => item.error !== undefined)?.error ??
        result.teardownErrors[0]?.error ??
        new PipelineError('PLUGIN_ERROR', `Import run ended with status ${result.status}`);
      callback(firstError);
    },
    (err) => {
      callback(err);
    },
  );
}
