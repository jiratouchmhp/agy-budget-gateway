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
  WarningReason,
} from './types.ts';

let nextRunIdCounter = 1;

interface NormalizedPlugin {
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

type HookOutcome =
  | { kind: 'ok'; record?: ImportRecord | null }
  | { kind: 'error'; error: PipelineError }
  | { kind: 'step_timeout'; error: PipelineError }
  | { kind: 'run_timeout'; error: PipelineError }
  | { kind: 'cancelled' };

interface ActiveInvocation {
  endByPipeline(kind: 'step_timeout' | 'run_timeout' | 'cancelled', error?: PipelineError): void;
  abortSignal(reason?: unknown): void;
}

interface CancelableWait {
  cancel(reason: 'cancelled' | 'run_timeout'): void;
}

interface SemaphoreWaiter {
  done: boolean;
  onGranted(): void;
  onCancelled(reason: 'cancelled' | 'run_timeout'): void;
}

interface PluginSemaphore {
  acquire(
    onGranted: () => void,
    onCancelled: (reason: 'cancelled' | 'run_timeout') => void,
  ): CancelableWait;
  release(): void;
}

function createPluginSemaphore(limit: number): PluginSemaphore {
  let inUse = 0;
  const queue: SemaphoreWaiter[] = [];
  const grantQueue: SemaphoreWaiter[] = [];
  let draining = false;

  const drainGrants = (): void => {
    if (draining) return;
    draining = true;
    try {
      while (grantQueue.length > 0) {
        const waiter = grantQueue.shift()!;
        waiter.onGranted();
      }
    } finally {
      draining = false;
    }
  };

  return {
    acquire(onGranted, onCancelled) {
      if (inUse < limit) {
        inUse++;
        const waiter: SemaphoreWaiter = { done: true, onGranted, onCancelled };
        grantQueue.push(waiter);
        drainGrants();
        return { cancel() {} };
      }
      const waiter: SemaphoreWaiter = { done: false, onGranted, onCancelled };
      queue.push(waiter);
      return {
        cancel(reason) {
          if (waiter.done) return;
          waiter.done = true;
          const idx = queue.indexOf(waiter);
          if (idx >= 0) queue.splice(idx, 1);
          waiter.onCancelled(reason);
        },
      };
    },
    release() {
      inUse--;
      while (inUse < limit && queue.length > 0) {
        const next = queue.shift()!;
        if (next.done) continue;
        next.done = true;
        inUse++;
        grantQueue.push(next);
      }
      drainGrants();
    },
  };
}

function isPlainRecord(value: unknown): value is ImportRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return false;
  }
  return typeof (value as { then?: unknown }).then === 'function';
}

function suppressUnhandledRejection(value: unknown): void {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return;
  }
  try {
    const thenFn = (value as { then?: unknown }).then;
    if (typeof thenFn === 'function') {
      thenFn.call(
        value,
        () => {},
        () => {},
      );
    }
  } catch {
    // Ignore errors from inspecting or attaching to a callback return value.
  }
}

function isCallbackHook(
  mode: PluginMode | undefined,
  fn: (...args: unknown[]) => unknown,
  stage: Stage,
): boolean {
  if (mode === 'callback') return true;
  if (mode === 'async') return false;
  if (fn.constructor?.name === 'AsyncFunction') return false;
  const minArity = stage === 'process' ? 3 : 2;
  return fn.length >= minArity;
}

function validateConcurrency(value: unknown, label = 'concurrency'): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new PipelineError('INVALID_CONFIG', `${label} must be an integer >= 1`);
  }
  return value;
}

function validateRetries(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new PipelineError('INVALID_CONFIG', `plugin "${name}" retries must be an integer >= 0`);
  }
  return value;
}

function validateRetryDelayMs(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new PipelineError(
      'INVALID_CONFIG',
      `plugin "${name}" retryDelayMs must be a finite number >= 0`,
    );
  }
  return value;
}

function validateKeyField(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PipelineError('INVALID_CONFIG', 'keyField must be a non-empty string or null');
  }
  return value;
}

function readRecordKey(record: unknown, keyField: string | null): string | null {
  if (keyField === null || typeof record !== 'object' || record === null) return null;
  if (!Object.hasOwn(record, keyField)) return null;
  const val = (record as Record<string, unknown>)[keyField];
  return typeof val === 'string' && val !== '' ? val : null;
}

function validateOnError(value: unknown): ErrorPolicy {
  if (value !== 'stop' && value !== 'continue') {
    throw new PipelineError('INVALID_CONFIG', "onError must be 'stop' or 'continue'");
  }
  return value;
}

function validateTimeout(value: unknown, fieldName: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new PipelineError('INVALID_CONFIG', `${fieldName} must be a finite number > 0 or null`);
  }
  return value;
}

function validateScheduler(value: unknown): TimerScheduler {
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof (value as TimerScheduler).now !== 'function' ||
    typeof (value as TimerScheduler).setTimeout !== 'function' ||
    typeof (value as TimerScheduler).clearTimeout !== 'function'
  ) {
    throw new PipelineError(
      'INVALID_CONFIG',
      'scheduler must provide now, setTimeout, and clearTimeout functions',
    );
  }
  return value as TimerScheduler;
}

function validateAbortSignal(value: unknown): AbortSignal {
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof (value as AbortSignal).aborted !== 'boolean' ||
    typeof (value as AbortSignal).addEventListener !== 'function' ||
    typeof (value as AbortSignal).removeEventListener !== 'function'
  ) {
    throw new PipelineError('INVALID_CONFIG', 'signal must be an AbortSignal');
  }
  return value as AbortSignal;
}

export function createPipeline(plugins: Plugin[], options?: PipelineOptions): Pipeline {
  if (!Array.isArray(plugins)) {
    throw new PipelineError('INVALID_CONFIG', 'plugins must be an array');
  }

  const seenNames = new Set<string>();
  const normalizedPlugins: NormalizedPlugin[] = [];

  for (let i = 0; i < plugins.length; i++) {
    const plugin = plugins[i];
    if (typeof plugin !== 'object' || plugin === null) {
      throw new PipelineError('INVALID_CONFIG', `plugin at index ${i} must be an object`);
    }
    if (typeof plugin.name !== 'string' || plugin.name.trim() === '') {
      throw new PipelineError('INVALID_CONFIG', `plugin at index ${i} must have a non-empty name`);
    }
    if (seenNames.has(plugin.name)) {
      throw new PipelineError('INVALID_CONFIG', `duplicate plugin name: "${plugin.name}"`);
    }
    seenNames.add(plugin.name);

    if (typeof plugin.process !== 'function') {
      throw new PipelineError(
        'INVALID_CONFIG',
        `plugin "${plugin.name}" must define a process function`,
      );
    }
    if (plugin.setup !== undefined && typeof plugin.setup !== 'function') {
      throw new PipelineError(
        'INVALID_CONFIG',
        `plugin "${plugin.name}" setup must be a function when provided`,
      );
    }
    if (plugin.teardown !== undefined && typeof plugin.teardown !== 'function') {
      throw new PipelineError(
        'INVALID_CONFIG',
        `plugin "${plugin.name}" teardown must be a function when provided`,
      );
    }

    const mode = 'mode' in plugin ? plugin.mode : undefined;
    if (mode !== undefined && mode !== 'callback' && mode !== 'async') {
      throw new PipelineError(
        'INVALID_CONFIG',
        `plugin "${plugin.name}" mode must be 'callback' or 'async' when provided`,
      );
    }

    const retries = plugin.retries !== undefined ? validateRetries(plugin.retries, plugin.name) : 0;
    const retryDelayMs =
      plugin.retryDelayMs !== undefined
        ? validateRetryDelayMs(plugin.retryDelayMs, plugin.name)
        : 0;
    const pluginConcurrency =
      plugin.concurrency !== undefined
        ? validateConcurrency(plugin.concurrency, `plugin "${plugin.name}" concurrency`)
        : null;

    normalizedPlugins.push({
      plugin,
      name: plugin.name,
      mode,
      retries,
      retryDelayMs,
      concurrency: pluginConcurrency,
      setup: plugin.setup as ((...args: unknown[]) => unknown) | undefined,
      process: plugin.process as (...args: unknown[]) => unknown,
      teardown: plugin.teardown as ((...args: unknown[]) => unknown) | undefined,
    });
  }

  if (
    options !== undefined &&
    (typeof options !== 'object' || options === null || Array.isArray(options))
  ) {
    throw new PipelineError('INVALID_CONFIG', 'options must be an object when provided');
  }

  const defaultConcurrency =
    options?.concurrency !== undefined ? validateConcurrency(options.concurrency) : 1;
  const defaultOnError =
    options?.onError !== undefined ? validateOnError(options.onError) : 'stop';
  const defaultStepTimeoutMs =
    options?.stepTimeoutMs !== undefined
      ? validateTimeout(options.stepTimeoutMs, 'stepTimeoutMs')
      : null;
  const defaultRunTimeoutMs =
    options?.runTimeoutMs !== undefined
      ? validateTimeout(options.runTimeoutMs, 'runTimeoutMs')
      : null;
  const defaultTeardownTimeoutMs: number | null | undefined =
    options?.teardownTimeoutMs !== undefined
      ? validateTimeout(options.teardownTimeoutMs, 'teardownTimeoutMs')
      : undefined;
  const defaultKeyField =
    options?.keyField !== undefined ? validateKeyField(options.keyField) : null;
  const scheduler =
    options?.scheduler !== undefined ? validateScheduler(options.scheduler) : systemScheduler;

  let onWarning: ((warning: PipelineWarning) => void) | undefined;
  if (options?.onWarning !== undefined) {
    if (typeof options.onWarning !== 'function') {
      throw new PipelineError('INVALID_CONFIG', 'onWarning must be a function when provided');
    }
    onWarning = options.onWarning;
  }

  const run = (records: ImportRecord[], runOptions?: RunOptions): Promise<RunResult> => {
    if (!Array.isArray(records)) {
      return Promise.reject(new PipelineError('INVALID_CONFIG', 'records must be an array'));
    }

    let callerSignal: AbortSignal | undefined;
    let concurrency: number;
    let onError: ErrorPolicy;
    let stepTimeoutMs: number | null;
    let runTimeoutMs: number | null;
    let teardownTimeoutMs: number | null;
    let keyField: string | null;
    let onItem: ((item: ItemResult) => void) | undefined;

    try {
      if (
        runOptions !== undefined &&
        (typeof runOptions !== 'object' || runOptions === null || Array.isArray(runOptions))
      ) {
        throw new PipelineError('INVALID_CONFIG', 'runOptions must be an object when provided');
      }

      callerSignal =
        runOptions?.signal !== undefined ? validateAbortSignal(runOptions.signal) : undefined;
      concurrency =
        runOptions?.concurrency !== undefined
          ? validateConcurrency(runOptions.concurrency)
          : defaultConcurrency;
      onError =
        runOptions?.onError !== undefined ? validateOnError(runOptions.onError) : defaultOnError;
      stepTimeoutMs =
        runOptions?.stepTimeoutMs !== undefined
          ? validateTimeout(runOptions.stepTimeoutMs, 'stepTimeoutMs')
          : defaultStepTimeoutMs;
      runTimeoutMs =
        runOptions?.runTimeoutMs !== undefined
          ? validateTimeout(runOptions.runTimeoutMs, 'runTimeoutMs')
          : defaultRunTimeoutMs;

      if (runOptions?.teardownTimeoutMs !== undefined) {
        teardownTimeoutMs = validateTimeout(runOptions.teardownTimeoutMs, 'teardownTimeoutMs');
      } else if (defaultTeardownTimeoutMs !== undefined) {
        teardownTimeoutMs = defaultTeardownTimeoutMs;
      } else {
        teardownTimeoutMs = stepTimeoutMs;
      }

      keyField =
        runOptions?.keyField !== undefined ? validateKeyField(runOptions.keyField) : defaultKeyField;

      if (runOptions?.onItem !== undefined) {
        if (typeof runOptions.onItem !== 'function') {
          throw new PipelineError('INVALID_CONFIG', 'onItem must be a function when provided');
        }
        onItem = runOptions.onItem;
      }
    } catch (err) {
      return Promise.reject(err);
    }

    const inputRecords = records.slice();
    const totalRecords = inputRecords.length;
    const runId = `run-${nextRunIdCounter++}`;

    if (callerSignal?.aborted) {
      const cancelledItems: ItemResult[] = new Array(totalRecords);
      for (let i = 0; i < totalRecords; i++) {
        cancelledItems[i] = { index: i, status: 'cancelled', record: null };
      }
      return Promise.resolve({
        runId,
        status: 'cancelled',
        items: cancelledItems,
        setupError: null,
        teardownErrors: [],
        warnings: [],
      });
    }

    const recordKeys: Array<string | null> = new Array(totalRecords);
    const clonedRecords: ImportRecord[] = new Array(totalRecords);
    for (let i = 0; i < totalRecords; i++) {
      recordKeys[i] = readRecordKey(inputRecords[i], keyField);
      clonedRecords[i] = structuredClone(inputRecords[i]);
    }

    return new Promise<RunResult>((resolve) => {
      const pluginStates: Record<string, unknown>[] = normalizedPlugins.map(() => ({}));
      const pluginSemaphores: Array<PluginSemaphore | null> = normalizedPlugins.map((p) =>
        p.concurrency !== null ? createPluginSemaphore(p.concurrency) : null,
      );
      const items: Array<ItemResult | undefined> = new Array(totalRecords);
      const setupCompletedPlugins: number[] = [];
      let setupError: StageFailure | null = null;
      const teardownErrors: StageFailure[] = [];
      const warnings: PipelineWarning[] = [];

      let phase: 'setup' | 'process' | 'teardown' | 'done' = 'setup';
      let hardEnded = false;
      let cancelledBySignal = false;
      let runTimedOut = false;
      let runResolved = false;

      let runTimerHandle: unknown = null;
      let hasRunTimer = false;
      let runDeadline: number | null = null;
      let callerSignalAttached = false;

      let nextEmitIndex = 0;
      let flushingItems = false;
      let teardownDeferred = false;

      let activeSetup: { pluginName: string; invocation: ActiveInvocation } | null = null;
      const activeProcess = new Map<number, { pluginName: string; invocation: ActiveInvocation }>();
      const activePluginByRecord = new Map<number, string>();
      const activeWaits = new Set<CancelableWait>();

      const flushItems = (): void => {
        if (!onItem || flushingItems) return;
        flushingItems = true;
        try {
          while (nextEmitIndex < totalRecords && items[nextEmitIndex] !== undefined) {
            const idx = nextEmitIndex++;
            const item = items[idx]!;
            const delivered: ItemResult =
              item.record !== null
                ? { ...item, record: structuredClone(item.record) }
                : { ...item };
            onItem(delivered);
          }
        } finally {
          flushingItems = false;
        }
        if (teardownDeferred) {
          teardownDeferred = false;
          startTeardown();
        }
      };

      const setItem = (index: number, item: ItemResult): void => {
        if (items[index] !== undefined) return;
        items[index] = item;
        flushItems();
      };

      const cancelAllWaits = (reason: 'cancelled' | 'run_timeout'): void => {
        for (const wait of [...activeWaits]) {
          wait.cancel(reason);
        }
      };

      const emitWarning = (
        plugin: string,
        stage: Stage,
        recordIndex: number | null,
        reason: WarningReason,
        hasError: boolean,
        error?: unknown,
      ): void => {
        const warning: PipelineWarning = hasError
          ? { plugin, stage, recordIndex, reason, error }
          : { plugin, stage, recordIndex, reason };
        if (!runResolved) {
          warnings.push(warning);
        }
        if (onWarning) {
          onWarning(warning);
        }
      };

      const clearRunTimer = (): void => {
        if (hasRunTimer) {
          hasRunTimer = false;
          const handle = runTimerHandle;
          runTimerHandle = null;
          scheduler.clearTimeout(handle);
        }
      };

      const detachCallerSignal = (): void => {
        if (callerSignal && callerSignalAttached) {
          callerSignalAttached = false;
          callerSignal.removeEventListener('abort', onCallerAbort);
        }
      };

      const finishRun = (): void => {
        if (phase === 'done') return;
        phase = 'done';
        clearRunTimer();
        detachCallerSignal();

        const finalItems: ItemResult[] = new Array(totalRecords);
        for (let i = 0; i < totalRecords; i++) {
          finalItems[i] = items[i] ?? { index: i, status: 'cancelled', record: null };
        }

        let status: RunStatus;
        if (cancelledBySignal) {
          status = 'cancelled';
        } else if (runTimedOut) {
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
        resolve({
          runId,
          status,
          items: finalItems,
          setupError,
          teardownErrors,
          warnings,
        });
      };

      const invokeHook = (
        entry: NormalizedPlugin,
        pluginIndex: number,
        stage: Stage,
        fn: (...args: unknown[]) => unknown,
        recordIndex: number | null,
        attempt: number,
        record: ImportRecord | undefined,
        timeoutMs: number | null,
        checkRunDeadline: boolean,
        registerActive: ((invocation: ActiveInvocation) => void) | null,
        onOutcome: (outcome: HookOutcome) => void,
      ): ActiveInvocation => {
        const controller = new AbortController();
        const baseCtx: PluginContext = {
          pluginName: entry.name,
          runId,
          state: pluginStates[pluginIndex],
          signal: controller.signal,
        };
        const ctx: PluginContext | ProcessContext =
          stage === 'process' ? { ...baseCtx, recordIndex: recordIndex!, attempt } : baseCtx;

        let status: 'pending' | 'self_settled' | 'pipeline_ended' = 'pending';
        let stepTimerHandle: unknown = null;
        let hasStepTimer = false;
        let calling = true;
        let deferredOutcome: HookOutcome | null = null;

        const clearStepTimer = (): void => {
          if (hasStepTimer) {
            hasStepTimer = false;
            const handle = stepTimerHandle;
            stepTimerHandle = null;
            scheduler.clearTimeout(handle);
          }
        };

        const deliver = (outcome: HookOutcome): void => {
          if (calling) {
            deferredOutcome = outcome;
          } else {
            onOutcome(outcome);
          }
        };

        const settleSelfSuccess = (rawValue: unknown): void => {
          if (status === 'self_settled') {
            emitWarning(entry.name, stage, recordIndex, 'duplicate-callback', false);
            return;
          }
          if (status === 'pipeline_ended') {
            emitWarning(entry.name, stage, recordIndex, 'late-settlement', false);
            return;
          }
          status = 'self_settled';
          clearStepTimer();

          if (stage !== 'process') {
            deliver({ kind: 'ok' });
            return;
          }

          if (rawValue === null) {
            deliver({ kind: 'ok', record: null });
            return;
          }

          if (!isPlainRecord(rawValue)) {
            deliver({
              kind: 'error',
              error: wrapPluginError(
                new TypeError('Plugin must return a plain record object or null'),
                { plugin: entry.name, stage: 'process', recordIndex: recordIndex! },
              ),
            });
            return;
          }

          try {
            const cloned = structuredClone(rawValue);
            deliver({ kind: 'ok', record: cloned });
          } catch (cloneErr) {
            deliver({
              kind: 'error',
              error: wrapPluginError(cloneErr, {
                plugin: entry.name,
                stage: 'process',
                recordIndex: recordIndex!,
              }),
            });
          }
        };

        const settleSelfError = (err: unknown): void => {
          if (status === 'self_settled') {
            emitWarning(entry.name, stage, recordIndex, 'duplicate-callback', true, err);
            return;
          }
          if (status === 'pipeline_ended') {
            emitWarning(entry.name, stage, recordIndex, 'late-settlement', true, err);
            return;
          }
          status = 'self_settled';
          clearStepTimer();

          const details =
            recordIndex !== null
              ? { plugin: entry.name, stage, recordIndex }
              : { plugin: entry.name, stage };
          deliver({
            kind: 'error',
            error: wrapPluginError(err, details),
          });
        };

        const endByPipeline = (
          kind: 'step_timeout' | 'run_timeout' | 'cancelled',
          error?: PipelineError,
        ): void => {
          if (status !== 'pending') return;
          status = 'pipeline_ended';
          clearStepTimer();
          controller.abort(
            error ??
              new PipelineError(
                'CANCELLED',
                `Plugin "${entry.name}" cancelled during ${stage}`,
                recordIndex !== null
                  ? { plugin: entry.name, stage, recordIndex }
                  : { plugin: entry.name, stage },
              ),
          );
          if (kind === 'cancelled') {
            deliver({ kind: 'cancelled' });
          } else {
            deliver({ kind, error: error! });
          }
        };

        const invocation: ActiveInvocation = {
          endByPipeline,
          abortSignal(reason?: unknown) {
            if (!controller.signal.aborted) {
              controller.abort(reason);
            }
          },
        };

        if (registerActive) {
          registerActive(invocation);
        }

        if (timeoutMs !== null) {
          const stepDeadline = scheduler.now() + timeoutMs;
          hasStepTimer = true;
          stepTimerHandle = scheduler.setTimeout(() => {
            hasStepTimer = false;
            stepTimerHandle = null;
            if (status !== 'pending') return;
            if (
              checkRunDeadline &&
              runDeadline !== null &&
              (scheduler.now() >= runDeadline || stepDeadline >= runDeadline)
            ) {
              triggerRunTimeout();
              return;
            }
            const err = new PipelineError(
              'STEP_TIMEOUT',
              `Plugin "${entry.name}" timed out after ${timeoutMs}ms during ${stage}`,
              recordIndex !== null
                ? { plugin: entry.name, stage, recordIndex }
                : { plugin: entry.name, stage },
            );
            endByPipeline('step_timeout', err);
          }, timeoutMs);
        }

        const useCallback = isCallbackHook(entry.mode, fn, stage);

        try {
          if (useCallback) {
            const done = (err: unknown, result?: unknown): void => {
              if (err !== null && err !== undefined) {
                settleSelfError(err);
              } else {
                settleSelfSuccess(result);
              }
            };
            const ret =
              stage === 'process'
                ? fn.call(entry.plugin, record, ctx, done)
                : fn.call(entry.plugin, ctx, done);
            suppressUnhandledRejection(ret);
          } else {
            const ret =
              stage === 'process' ? fn.call(entry.plugin, record, ctx) : fn.call(entry.plugin, ctx);
            if (isThenable(ret)) {
              ret.then(
                (val) => {
                  settleSelfSuccess(val);
                },
                (err) => {
                  settleSelfError(err);
                },
              );
            } else {
              settleSelfSuccess(ret);
            }
          }
        } catch (err) {
          settleSelfError(err);
        } finally {
          calling = false;
        }

        if (deferredOutcome !== null) {
          const out = deferredOutcome;
          deferredOutcome = null;
          onOutcome(out);
        }

        return invocation;
      };

      const startTeardown = (): void => {
        if (phase === 'teardown' || phase === 'done') return;
        flushItems();
        if (flushingItems) {
          teardownDeferred = true;
          return;
        }
        phase = 'teardown';
        clearRunTimer();
        detachCallerSignal();

        let idx = setupCompletedPlugins.length - 1;
        let stepping = false;
        let needsStep = false;

        const stepTeardown = (): void => {
          if (stepping) {
            needsStep = true;
            return;
          }
          stepping = true;
          try {
            while (true) {
              needsStep = false;
              while (idx >= 0) {
                const pluginIndex = setupCompletedPlugins[idx];
                const entry = normalizedPlugins[pluginIndex];
                idx--;

                if (!entry.teardown) {
                  continue;
                }

                let settledSync = false;
                invokeHook(
                  entry,
                  pluginIndex,
                  'teardown',
                  entry.teardown,
                  null,
                  1,
                  undefined,
                  teardownTimeoutMs,
                  false,
                  null,
                  (outcome) => {
                    if (outcome.kind === 'error' || outcome.kind === 'step_timeout') {
                      teardownErrors.push({
                        plugin: entry.name,
                        stage: 'teardown',
                        error: outcome.error,
                      });
                    }
                    settledSync = true;
                    if (!stepping) {
                      stepTeardown();
                    } else {
                      needsStep = true;
                    }
                  },
                );

                if (!settledSync) {
                  return;
                }
              }

              if (!needsStep) {
                finishRun();
                return;
              }
            }
          } finally {
            stepping = false;
          }
        };

        stepTeardown();
      };

      const triggerRunTimeout = (): void => {
        if (phase === 'teardown' || phase === 'done' || hardEnded) return;
        hardEnded = true;
        runTimedOut = true;
        clearRunTimer();

        if (phase === 'setup') {
          const currentSetup = activeSetup;
          activeSetup = null;
          if (currentSetup) {
            const err = new PipelineError(
              'RUN_TIMEOUT',
              `Run timed out after ${runTimeoutMs}ms during setup of plugin "${currentSetup.pluginName}"`,
              { plugin: currentSetup.pluginName, stage: 'setup' },
            );
            setupError = { plugin: currentSetup.pluginName, stage: 'setup', error: err };
            currentSetup.invocation.endByPipeline('run_timeout', err);
          }
          for (let i = 0; i < totalRecords; i++) {
            items[i] = {
              index: i,
              status: 'timed_out',
              record: null,
              error: new PipelineError(
                'RUN_TIMEOUT',
                `Run timed out after ${runTimeoutMs}ms`,
                { stage: 'process', recordIndex: i },
              ),
            };
          }
          startTeardown();
          return;
        }

        if (phase === 'process') {
          const entries = [...activeProcess.entries()];
          activeProcess.clear();
          for (const [recordIndex, entry] of entries) {
            const err = new PipelineError(
              'RUN_TIMEOUT',
              `Run timed out after ${runTimeoutMs}ms during plugin "${entry.pluginName}"`,
              { plugin: entry.pluginName, stage: 'process', recordIndex },
            );
            items[recordIndex] = {
              index: recordIndex,
              status: 'timed_out',
              record: null,
              plugin: entry.pluginName,
              error: err,
            };
          }
          for (let i = 0; i < totalRecords; i++) {
            if (items[i] === undefined) {
              const atPlugin = activePluginByRecord.get(i);
              items[i] = atPlugin !== undefined
                ? {
                    index: i,
                    status: 'timed_out',
                    record: null,
                    plugin: atPlugin,
                    error: new PipelineError(
                      'RUN_TIMEOUT',
                      `Run timed out after ${runTimeoutMs}ms`,
                      { plugin: atPlugin, stage: 'process', recordIndex: i },
                    ),
                  }
                : {
                    index: i,
                    status: 'timed_out',
                    record: null,
                    error: new PipelineError(
                      'RUN_TIMEOUT',
                      `Run timed out after ${runTimeoutMs}ms`,
                      { stage: 'process', recordIndex: i },
                    ),
                  };
            }
          }
          cancelAllWaits('run_timeout');
          for (const [recordIndex, entry] of entries) {
            entry.invocation.endByPipeline('run_timeout', items[recordIndex]!.error);
          }
          startTeardown();
        }
      };

      const onCallerAbort = (): void => {
        if (phase === 'teardown' || phase === 'done' || hardEnded) return;
        hardEnded = true;
        cancelledBySignal = true;
        clearRunTimer();

        if (phase === 'setup') {
          const currentSetup = activeSetup;
          activeSetup = null;
          if (currentSetup) {
            currentSetup.invocation.endByPipeline('cancelled');
          }
          for (let i = 0; i < totalRecords; i++) {
            items[i] = { index: i, status: 'cancelled', record: null };
          }
          startTeardown();
          return;
        }

        if (phase === 'process') {
          const entries = [...activeProcess.entries()];
          activeProcess.clear();
          for (let i = 0; i < totalRecords; i++) {
            if (items[i] === undefined) {
              items[i] = { index: i, status: 'cancelled', record: null };
            }
          }
          cancelAllWaits('cancelled');
          for (const [, entry] of entries) {
            entry.invocation.endByPipeline('cancelled');
          }
          startTeardown();
        }
      };

      const startProcess = (): void => {
        if (hardEnded) return;
        phase = 'process';

        if (totalRecords === 0) {
          startTeardown();
          return;
        }

        if (normalizedPlugins.length === 0) {
          for (let i = 0; i < totalRecords; i++) {
            items[i] = { index: i, status: 'ok', record: clonedRecords[i] };
          }
          startTeardown();
          return;
        }

        const started = new Array<boolean>(totalRecords).fill(false);
        const activeKeys = new Set<string>();
        let inFlightCount = 0;
        let stopped = false;
        const actions: Array<() => void> = [];
        let drainingActions = false;

        const drainActions = (): void => {
          if (drainingActions) return;
          drainingActions = true;
          try {
            while (actions.length > 0) {
              const fn = actions.shift()!;
              fn();
            }
          } finally {
            drainingActions = false;
          }
        };

        const enqueue = (fn: () => void): void => {
          actions.push(fn);
          drainActions();
        };

        const pickEligibleIndex = (): number => {
          for (let i = 0; i < totalRecords; i++) {
            if (started[i]) continue;
            const key = recordKeys[i];
            if (key !== null && activeKeys.has(key)) continue;
            started[i] = true;
            if (key !== null) activeKeys.add(key);
            return i;
          }
          return -1;
        };

        const checkProcessDone = (): void => {
          if (hardEnded) return;
          if (inFlightCount === 0) {
            for (let i = 0; i < totalRecords; i++) {
              if (items[i] === undefined) {
                items[i] = { index: i, status: 'cancelled', record: null };
              }
            }
            startTeardown();
          }
        };

        const releaseRecord = (recordIndex: number, key: string | null): void => {
          activePluginByRecord.delete(recordIndex);
          if (key !== null) activeKeys.delete(key);
          inFlightCount--;
        };

        const completeRecord = (
          recordIndex: number,
          key: string | null,
          item: ItemResult,
          stopError?: PipelineError,
        ): void => {
          releaseRecord(recordIndex, key);
          if (stopError && onError === 'stop' && !stopped) {
            stopped = true;
            cancelAllWaits('cancelled');
            const siblings = [...activeProcess.values()];
            for (const sibling of siblings) {
              sibling.invocation.abortSignal(stopError);
            }
          }
          setItem(recordIndex, item);
          launchMore();
        };

        const runAttempt = (
          recordIndex: number,
          key: string | null,
          pluginIndex: number,
          stageInput: ImportRecord,
          attempt: number,
        ): void => {
          if (hardEnded) {
            releaseRecord(recordIndex, key);
            return;
          }
          if (stopped) {
            completeRecord(recordIndex, key, {
              index: recordIndex,
              status: 'cancelled',
              record: null,
            });
            return;
          }

          const entry = normalizedPlugins[pluginIndex];
          const sem = pluginSemaphores[pluginIndex];
          activePluginByRecord.set(recordIndex, entry.name);

          const executeWithSlot = (releaseSlot: () => void): void => {
            if (hardEnded) {
              releaseSlot();
              releaseRecord(recordIndex, key);
              return;
            }
            if (stopped) {
              releaseSlot();
              completeRecord(recordIndex, key, {
                index: recordIndex,
                status: 'cancelled',
                record: null,
              });
              return;
            }

            let attemptInput: ImportRecord;
            try {
              attemptInput = structuredClone(stageInput);
            } catch (cloneErr) {
              releaseSlot();
              const err = wrapPluginError(cloneErr, {
                plugin: entry.name,
                stage: 'process',
                recordIndex,
              });
              completeRecord(
                recordIndex,
                key,
                { index: recordIndex, status: 'error', record: null, plugin: entry.name, error: err },
                err,
              );
              return;
            }

            invokeHook(
              entry,
              pluginIndex,
              'process',
              entry.process,
              recordIndex,
              attempt,
              attemptInput,
              stepTimeoutMs,
              true,
              (inv) => {
                activeProcess.set(recordIndex, { pluginName: entry.name, invocation: inv });
              },
              (outcome) => {
                activeProcess.delete(recordIndex);
                releaseSlot();

                if (outcome.kind === 'run_timeout' || outcome.kind === 'cancelled' || hardEnded) {
                  releaseRecord(recordIndex, key);
                  return;
                }

                if (outcome.kind === 'ok') {
                  if (outcome.record === null) {
                    completeRecord(recordIndex, key, {
                      index: recordIndex,
                      status: 'skipped',
                      record: null,
                    });
                    return;
                  }
                  if (pluginIndex === normalizedPlugins.length - 1) {
                    completeRecord(recordIndex, key, {
                      index: recordIndex,
                      status: 'ok',
                      record: outcome.record!,
                    });
                    return;
                  }
                  if (stopped) {
                    completeRecord(recordIndex, key, {
                      index: recordIndex,
                      status: 'cancelled',
                      record: null,
                    });
                    return;
                  }
                  const nextRecord = outcome.record!;
                  enqueue(() => runAttempt(recordIndex, key, pluginIndex + 1, nextRecord, 1));
                  return;
                }

                if (attempt <= entry.retries && !stopped && !hardEnded) {
                  const delay = entry.retryDelayMs * 2 ** (attempt - 1);
                  if (delay === 0) {
                    if (runDeadline !== null && scheduler.now() >= runDeadline) {
                      triggerRunTimeout();
                      releaseRecord(recordIndex, key);
                      return;
                    }
                    enqueue(() => runAttempt(recordIndex, key, pluginIndex, stageInput, attempt + 1));
                    return;
                  }

                  const targetAt = scheduler.now() + delay;
                  let doneWait = false;
                  let hasTimer = false;
                  let handle: unknown = null;
                  const waitObj: CancelableWait = {
                    cancel() {
                      if (doneWait) return;
                      doneWait = true;
                      if (hasTimer) {
                        hasTimer = false;
                        scheduler.clearTimeout(handle);
                        handle = null;
                      }
                      activeWaits.delete(waitObj);
                      if (hardEnded) {
                        releaseRecord(recordIndex, key);
                      } else {
                        enqueue(() =>
                          completeRecord(recordIndex, key, {
                            index: recordIndex,
                            status: 'cancelled',
                            record: null,
                          }),
                        );
                      }
                    },
                  };
                  activeWaits.add(waitObj);
                  hasTimer = true;
                  handle = scheduler.setTimeout(() => {
                    hasTimer = false;
                    handle = null;
                    if (doneWait) return;
                    doneWait = true;
                    activeWaits.delete(waitObj);
                    if (
                      runDeadline !== null &&
                      (scheduler.now() >= runDeadline || targetAt >= runDeadline)
                    ) {
                      triggerRunTimeout();
                      releaseRecord(recordIndex, key);
                      return;
                    }
                    enqueue(() => runAttempt(recordIndex, key, pluginIndex, stageInput, attempt + 1));
                  }, delay);
                  return;
                }

                const itemStatus = outcome.kind === 'step_timeout' ? 'timed_out' : 'error';
                completeRecord(
                  recordIndex,
                  key,
                  {
                    index: recordIndex,
                    status: itemStatus,
                    record: null,
                    plugin: entry.name,
                    error: outcome.error,
                  },
                  outcome.error,
                );
              },
            );
          };

          if (!sem) {
            executeWithSlot(() => {});
            return;
          }

          let released = false;
          const releaseOnce = (): void => {
            if (released) return;
            released = true;
            sem.release();
          };
          let registered = false;
          let ticket: CancelableWait = { cancel() {} };
          const waitObj: CancelableWait = {
            cancel(reason) {
              ticket.cancel(reason);
            },
          };
          let resolvedBeforeReturn = false;
          ticket = sem.acquire(
            () => {
              resolvedBeforeReturn = true;
              if (registered) {
                activeWaits.delete(waitObj);
                registered = false;
              }
              enqueue(() => executeWithSlot(releaseOnce));
            },
            () => {
              resolvedBeforeReturn = true;
              if (registered) {
                activeWaits.delete(waitObj);
                registered = false;
              }
              if (hardEnded) {
                releaseRecord(recordIndex, key);
              } else {
                enqueue(() =>
                  completeRecord(recordIndex, key, {
                    index: recordIndex,
                    status: 'cancelled',
                    record: null,
                  }),
                );
              }
            },
          );
          if (!resolvedBeforeReturn) {
            activeWaits.add(waitObj);
            registered = true;
          }
        };

        const launchMore = (): void => {
          enqueue(() => {
            while (!hardEnded && !stopped && inFlightCount < concurrency) {
              const recordIndex = pickEligibleIndex();
              if (recordIndex < 0) break;
              inFlightCount++;
              const key = recordKeys[recordIndex];
              const rec = clonedRecords[recordIndex];
              actions.push(() => runAttempt(recordIndex, key, 0, rec, 1));
            }
            if (actions.length === 0) {
              checkProcessDone();
            }
          });
        };

        launchMore();
      };

      const startSetup = (): void => {
        if (runTimeoutMs !== null) {
          runDeadline = scheduler.now() + runTimeoutMs;
          hasRunTimer = true;
          runTimerHandle = scheduler.setTimeout(() => {
            hasRunTimer = false;
            runTimerHandle = null;
            triggerRunTimeout();
          }, runTimeoutMs);
        }

        if (callerSignal) {
          callerSignalAttached = true;
          callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        }

        let pluginIndex = 0;

        const stepSetup = (): void => {
          while (!hardEnded && pluginIndex < normalizedPlugins.length) {
            const idx = pluginIndex;
            const entry = normalizedPlugins[idx];
            pluginIndex++;

            if (!entry.setup) {
              setupCompletedPlugins.push(idx);
              continue;
            }

            let settledSync = false;
            let syncOk = false;
            let isSyncCall = true;

            const handleSetupOutcome = (outcome: HookOutcome): void => {
              activeSetup = null;
              if (outcome.kind === 'run_timeout' || outcome.kind === 'cancelled' || hardEnded) {
                return;
              }
              if (outcome.kind === 'ok') {
                setupCompletedPlugins.push(idx);
                syncOk = true;
                return;
              }
              setupError = { plugin: entry.name, stage: 'setup', error: outcome.error };
              for (let i = 0; i < totalRecords; i++) {
                items[i] = { index: i, status: 'cancelled', record: null };
              }
              startTeardown();
            };

            invokeHook(
              entry,
              idx,
              'setup',
              entry.setup,
              null,
              1,
              undefined,
              stepTimeoutMs,
              true,
              (inv) => {
                activeSetup = { pluginName: entry.name, invocation: inv };
              },
              (outcome) => {
                if (isSyncCall) {
                  settledSync = true;
                  handleSetupOutcome(outcome);
                } else {
                  handleSetupOutcome(outcome);
                  if (syncOk && !hardEnded) {
                    stepSetup();
                  }
                }
              },
            );
            isSyncCall = false;

            if (!settledSync) {
              return;
            }

            if (!syncOk || hardEnded) {
              return;
            }
          }

          if (!hardEnded) {
            startProcess();
          }
        };

        stepSetup();
      };

      startSetup();
    });
  };

  return { run };
}

/**
 * Legacy callback-based import runner. Runs with default options (concurrency 1,
 * onError 'stop', systemScheduler, no timeouts) and supports callback and async plugins.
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
        const output: ImportRecord[] = [];
        for (const item of result.items) {
          if (item.status === 'ok' && item.record !== null) {
            output.push(item.record);
          }
        }
        callback(null, output);
        return;
      }

      const firstError =
        result.setupError?.error ??
        result.items.find((item) => item.error !== undefined)?.error ??
        result.teardownErrors[0]?.error;

      callback(
        firstError ??
          new PipelineError('PLUGIN_ERROR', `Pipeline ended with status ${result.status}`),
      );
    },
    (err) => {
      callback(err);
    },
  );
}
