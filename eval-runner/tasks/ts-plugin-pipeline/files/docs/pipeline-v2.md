# Import pipeline v2 specification

This document defines how `createPipeline` and the updated import pipeline behave. Where the
existing code in `src/` disagrees with this document, this document wins.

## 1. Public API and configuration

`createPipeline(plugins, options?)` returns a `Pipeline` object with a single method:
`run(records, runOptions?): Promise<RunResult>`.

- Destructuring works: `const { run } = createPipeline(plugins)` must work when `run` is called
  without a `this` receiver.
- `createPipeline` validates its arguments and throws a `PipelineError` with `code: 'INVALID_CONFIG'`
  synchronously if anything is wrong:
  - `plugins` must be an array. Each plugin must have a non-empty `name` (`typeof plugin.name === 'string'`
    and `plugin.name.trim() !== ''`), no two plugins in the same pipeline may have the same `name`
    (exact string match), and `plugin.process` must be a function. Optional `setup` and `teardown`,
    when present (not `undefined`), must be functions. Optional `mode`, when present, must be
    `'callback'` or `'async'`. Optional `retries` (default `0`) must be an integer `>= 0`.
    Optional `retryDelayMs` (default `0`) must be a finite number `>= 0`. Optional `concurrency`
    (no per-plugin limit when omitted) must be an integer `>= 1`.
  - `concurrency` defaults to `1`. When given (not `undefined`), it must be an integer `>= 1`.
  - `onError` defaults to `'stop'`. When given (not `undefined`), it must be `'stop'` or `'continue'`.
  - `stepTimeoutMs`, `runTimeoutMs`, and `teardownTimeoutMs` each default to no limit. When given
    and not `null` or `undefined`, each must be a finite number `> 0`.
  - `keyField` defaults to `null` (no per-key serialization). When given and not `null` or
    `undefined`, it must be a non-empty string (`typeof keyField === 'string'` and
    `keyField.trim() !== ''`).
  - `scheduler` defaults to `systemScheduler`. All timers and clock reads must go through the
    pipeline's `scheduler`.
  - `onWarning` is optional and, when given, is called synchronously each time a warning is recorded.
- An empty `plugins` array is valid: every record finishes unchanged as `'ok'` (still deep-cloned).
- `runOptions` may pass `signal` (`AbortSignal`) and `onItem` (optional function, see section 4),
  and may override `concurrency`, `onError`, `stepTimeoutMs`, `runTimeoutMs`, `teardownTimeoutMs`,
  and `keyField` for that single run. In `runOptions`, `undefined` keeps the pipeline default, and
  `null` on a timeout field or `keyField` disables it for that run. If `runOptions` contains an
  invalid value (or `records` is not an array), `run()` rejects with `PipelineError`
  (`code: 'INVALID_CONFIG'`) without calling any plugin or scheduling any timer.
- `createPipeline` copies the `plugins` array and `options` object when called, and `run()` copies
  the `records` array and deep-clones each input record synchronously when called (once arguments
  are validated and `signal` is not already aborted). Mutating those arrays, option objects, or
  input records later (including while `setup` is running or while a record waits to start) has no
  effect on the pipeline or the run.

## 2. Plugin shapes and legacy callback support

A plugin has `name`, `process`, optional `setup`, optional `teardown`, and optional `mode`
(`'callback' | 'async'`).

- **Legacy callback hooks** use Node-style error-first callbacks:
  `setup(ctx, done)`, `process(record, ctx, done)`, and `teardown(ctx, done)`.
  Any first argument to `done` other than `null` and `undefined` counts as an error. Both
  synchronous and asynchronous calls to `done` must work. The return value of a callback hook is
  ignored (if it happens to be a thenable, attach a no-op rejection handler so it cannot trigger an
  unhandled rejection).
- **Async and sync return hooks** use return values or promises:
  `setup(ctx)`, `process(record, ctx)`, and `teardown(ctx)`. They may declare fewer parameters
  (for example `async (record) => ...`) and may return either a Promise or a plain value.
- **Detecting which style to use:**
  - If `plugin.mode === 'callback'`, all present hooks on that plugin are called as callback hooks.
  - If `plugin.mode === 'async'`, all present hooks on that plugin are called as return/promise hooks.
  - If `plugin.mode` is omitted, each hook is inspected individually: it is treated as a callback
    hook if it is not an `async` function (`fn.constructor.name !== 'AsyncFunction'`) and its
    declared parameter count (`fn.length`) is at least `3` for `process`, or at least `2` for
    `setup` and `teardown`. Otherwise it is treated as a return/promise hook.
- **Receiver (`this`):** Every hook (`setup`, `process`, `teardown`) is called with its own plugin
  object as `this`, because stateful plugins store configuration or handles on `this`.
- **Context (`ctx`):** Each hook receives `{ pluginName, runId, state, signal }`, and `process`
  also receives `recordIndex` (0-based index in the input `records` array) and `attempt` (1-based
  attempt number for this plugin on this record: `1` on the initial try, `2` on the first retry,
  and so on). `state` is a plain object shared across `setup`, `process`, and `teardown` of the
  same plugin within one run only; it is never shared across different plugins or different runs.
- **Return values:**
  - `process` must produce either a plain object (an `ImportRecord` whose prototype is
    `Object.prototype` or `null`, not an array or built-in such as `Date`) to pass on, or `null` to
    skip the record. When a record is skipped, later plugins do not run on it and its outcome is
    `{ index, status: 'skipped', record: null }`. Producing `undefined` (including calling
    `done(null)` with no second argument), a primitive, an array, or a non-plain object fails the
    step with `PLUGIN_ERROR`.
  - Any return value or second callback argument from `setup` or `teardown` is ignored.
- **Record cloning:** Records contain plain cloneable data. Each input record is deep-cloned
  synchronously when `run()` is called (not deferred until a plugin runs), and each non-null record
  a plugin produces is deep-cloned immediately when it is returned, resolved, or passed to `done`
  (before later plugins see it or it is placed in `RunResult`), so later mutations by the caller or
  a plugin do not leak across boundaries.

## 3. Errors and return shape

Except for invalid `run()` arguments (which reject with `INVALID_CONFIG`), `run()` always resolves
to a `RunResult`:

```ts
{
  runId: string,
  status: 'completed' | 'failed' | 'cancelled' | 'timed_out',
  items: ItemResult[],          // one entry per input record, in input order
  setupError: StageFailure | null,
  teardownErrors: StageFailure[],
  warnings: PipelineWarning[],
}
```

- Any error thrown synchronously, rejected, or passed to `done(err)` by a plugin is wrapped in a
  `PipelineError` with `code: 'PLUGIN_ERROR'`, `plugin`, `stage`, `recordIndex` (for `process`),
  and `cause` set to the original value — even if the original value is not an `Error` or is
  already a `PipelineError`.
- Each `ItemResult` has `index` (0-based), `status` (`'ok' | 'skipped' | 'error' | 'cancelled' | 'timed_out'`),
  and `record` (the final cloned record when `'ok'`, otherwise `null`). When `status` is `'error'`
  or `'timed_out'`, `error` holds the `PipelineError` and `plugin` holds the name of the plugin
  the record was at (failed in, running in, waiting in a retry delay for, or queued for that
  plugin's concurrency slot); `plugin` is omitted when `runTimeoutMs` expired before the record
  started processing.
- `setupError` is `{ plugin, stage: 'setup', error }` when a `setup` hook fails with
  `PLUGIN_ERROR`, `STEP_TIMEOUT`, or `RUN_TIMEOUT`, and `null` otherwise (including when cancelled
  by `signal`).
- `teardownErrors` collects `{ plugin, stage: 'teardown', error }` entries in the order those
  teardown calls failed.
- **Overall `status` precedence** (first matching rule wins):
  1. `'cancelled'` if the caller's `signal` aborted before the `teardown` phase began (including
     before `run()` started, during `setup`, or during `process` — even if an error or drain had
     already started). If `runTimeoutMs` already ended `setup`/`process` before `signal` aborted,
     `'timed_out'` stays.
  2. `'timed_out'` if `runTimeoutMs` expired before the `teardown` phase began.
  3. `'failed'` if `setupError !== null`, any item has status `'error'` or `'timed_out'` (including
     when `onError` is `'continue'` or a step hit `stepTimeoutMs`), or `teardownErrors.length > 0`.
  4. `'completed'` otherwise (every item is `'ok'` or `'skipped'`, with no setup or teardown errors).

## 4. Lifecycle: setup, process, teardown

A run moves through three phases in order: `setup`, `process`, `teardown`.

1. **Setup** calls `plugin.setup` for each plugin in registration order (`0` to `n - 1`), waiting
   for each call to finish before starting the next. Even when `records` is empty, `setup` and
   `teardown` still run (unless `signal` is already aborted before `run()` starts; see section 6).
   - A plugin without `setup` counts as set up as soon as its turn in the `setup` phase is reached.
   - If plugin `k`'s `setup` fails (`PLUGIN_ERROR` or `STEP_TIMEOUT`), is timed out by
     `runTimeoutMs`, or is cancelled by `signal`, plugins `k + 1` through `n - 1` are not set up,
     no records are processed, and `teardown` runs only for plugins `0` through `k - 1` (in reverse
     order). Plugin `k` itself is not torn down.
   - When `setup` stops early, every entry in `items` is `'cancelled'` if setup failed or was
     cancelled, or `'timed_out'` (with `error.code === 'RUN_TIMEOUT'`) if `runTimeoutMs` expired.
2. **Process** sends each record through plugins `0` to `n - 1` in registration order.
   - At most `concurrency` records may be in flight at once. Whenever a slot is open, the pipeline
     starts the lowest-index unstarted record that is eligible (not blocked by `keyField`; see
     section 5b).
   - Within a single record, plugin `i + 1` starts only after plugin `i` succeeds with a non-null
     record.
   - `result.items` always matches the exact order of the input `records` array, regardless of
     which concurrent records finish first.
   - When `runOptions.onItem` is provided, each finalized item is delivered to `onItem` synchronously
     and exactly once, in strict ascending index order (`0` through `n - 1`), as soon as every
     earlier index has also been finalized — without waiting for later records to finish. Each
     delivered item gets a deep clone of `item.record` (when non-null), so mutating it inside
     `onItem` does not alter `result.items`. `onItem` calls are never nested: if an `onItem`
     callback synchronously finalizes additional items (for example by aborting `signal`), those
     items are delivered only after the current `onItem` call returns. All remaining items are
     delivered before `teardown` begins (unless `signal` was already aborted before `run()`
     started, in which case `onItem` is not called).
   - When `onError` is `'continue'`, a failed record (including `STEP_TIMEOUT`) is recorded and
     other records keep running; sibling records' `ctx.signal` is not aborted.
   - When `onError` is `'stop'`, the first final record failure (after any configured retries on
     that plugin are exhausted; including `STEP_TIMEOUT`) stops new records from starting and
     aborts the `ctx.signal` of every currently in-flight `process` call. Any record currently
     waiting in a retry delay or queued for a plugin's concurrency slot (not actively executing a
     plugin hook) is immediately cancelled (its retry timer or queue entry is removed and its
     status becomes `'cancelled'`). However, the pipeline still waits for each currently executing
     plugin call to finish, fail, or hit its step timeout before starting `teardown` (unless the
     caller's `signal` aborts or `runTimeoutMs` expires first, which stops waiting immediately per
     sections 5 and 6). A record whose current plugin finishes after a stop is never passed to
     later plugins and is never retried: if it finished the last plugin it keeps `'ok'`, if it
     returned `null` it keeps `'skipped'`, and otherwise it becomes `'cancelled'`. If that
     in-flight plugin call fails or times out after a stop was requested, the record is not retried
     and gets `'error'` or `'timed_out'` as usual. Unstarted records become `'cancelled'`.
3. **Teardown** runs once `setup` stops early or the `process` phase ends (whether `process`
   succeeded, failed, timed out, or was cancelled).
   - It calls `plugin.teardown` for every plugin that was set up and defines `teardown`, strictly
     in reverse registration order, waiting for each to settle before starting the next.
   - If one plugin's `teardown` fails or times out, the error is recorded in `teardownErrors` and
     teardown still continues for all remaining earlier plugins.
   - `run()` does not resolve until `teardown` has finished.

## 5. Time limits (and how teardown differs)

- **`stepTimeoutMs`** applies independently to each single `setup` call and each single
  `(record, plugin)` `process` call — not to the total time spent across all plugins for a record.
  When a step timer expires, the step ends with `PipelineError` (`code: 'STEP_TIMEOUT'`), the
  pipeline stops waiting for that call immediately, and that call's `ctx.signal` is aborted.
  Other in-flight records' `ctx.signal` are not aborted (unless `onError` is `'stop'` triggers the
  stop rule in section 4). Once a step timer expires, `STEP_TIMEOUT` wins even if the plugin calls
  `done` or resolves synchronously inside its `abort` listener or later.
- **`runTimeoutMs`** starts once at the beginning of `setup` and covers `setup` and `process`
  together as one shared budget. When it expires, the pipeline immediately aborts every in-flight
  `setup` or `process` call's `ctx.signal`, stops waiting for them, records already-finished items
  as they are, marks all in-flight and unstarted items as `'timed_out'` with `code: 'RUN_TIMEOUT'`,
  and proceeds straight to `teardown`. If a run deadline and a step deadline or retry delay fall
  at the exact same timestamp, `runTimeoutMs` wins (and a pending retry attempt is not started).
- **Teardown exception:** Unlike `setup` and `process`, `teardown` is **not** subject to
  `runTimeoutMs`. The run timer is cleared as soon as the `process` phase ends (or `setup` stops
  early), before `teardown` begins. Each plugin's `teardown` call instead gets its own independent
  timeout determined as follows:
  - if `teardownTimeoutMs` is specified (in `runOptions`, else in `options`), use that value
    (`null` means no timeout, even when `stepTimeoutMs` is set);
  - otherwise, inherit the effective `stepTimeoutMs` (no timeout if that is also unset or `null`).
  When a plugin's teardown times out, its `ctx.signal` is aborted, a `STEP_TIMEOUT` error is added
  to `teardownErrors`, and the pipeline moves on to the next earlier plugin with a fresh
  non-aborted `ctx.signal`.

## 5a. Retries

A plugin may set `retries` (default `0`, so `1 + retries` total attempts) and `retryDelayMs`
(default `0`).

- Retries apply to `process` only (never `setup` or `teardown`). Both `PLUGIN_ERROR` and
  `STEP_TIMEOUT` are retried while attempts remain; `RUN_TIMEOUT` and caller `signal` cancellation
  are never retried.
- Each attempt receives a fresh deep clone of the record as it entered that plugin (so mutations
  made by a failed attempt do not leak into the next attempt), a fresh non-aborted `ctx.signal`,
  its own `stepTimeoutMs` timer, and an incremented 1-based `ctx.attempt`.
- Between failed `attempt` and `attempt + 1`, the pipeline waits `retryDelayMs * 2 ** (attempt - 1)`
  milliseconds via `scheduler.setTimeout`. When `retryDelayMs` is `0`, no delay timer is scheduled.
- While waiting in a retry delay, the record still counts as in flight toward the pipeline's
  `concurrency` (and keeps its `keyField` lock if any), and `runTimeoutMs` continues to tick.
  If `onError: 'stop'`, `runTimeoutMs`, or `signal` triggers during the wait, the delay timer is
  cleared immediately and no further attempt starts.
- A retryable failure does not trigger `onError: 'stop'` until the final attempt fails. If all
  attempts fail, the item keeps the status (`'error'` or `'timed_out'`) and `error` of the final
  attempt. Late or duplicate callbacks from an earlier attempt are recorded as warnings and never
  affect later attempts.

## 5b. Per-plugin concurrency and key serialization

- **Per-plugin concurrency (`plugin.concurrency`):** When a plugin sets `concurrency`, at most that
  many `process` calls to that plugin may execute concurrently within a single run (limits are not
  shared across separate `run()` calls). Additional records reaching the plugin wait in FIFO order.
  - Queued records still count toward the pipeline's `concurrency` and keep their `keyField` lock.
  - `stepTimeoutMs` starts only once a record acquires a plugin slot and the hook is invoked — not
    while waiting in the plugin's queue. `runTimeoutMs` still ticks while waiting.
  - A plugin slot is released as soon as the attempt settles or is ended by the pipeline
    (`STEP_TIMEOUT`, `RUN_TIMEOUT`, or cancellation), including between retry attempts (even when
    `retryDelayMs` is `0`, so the record re-acquires the slot at the back of the FIFO queue). A
    late or duplicate callback must never release a slot twice.
  - On `onError: 'stop'`, `runTimeoutMs`, or cancellation, records queued waiting for a plugin slot
    are removed from the queue immediately and never invoke that plugin.
- **Key serialization (`keyField`):** When `keyField` is set, the pipeline reads the own property
  `record[keyField]` from each input record before any plugin runs. Only a non-empty string value
  (`typeof value === 'string' && value !== ''`, compared by exact string equality without trimming)
  forms a key; `null`, `undefined`, `''`, and non-strings do not serialize with anything.
  - At most one record holding a given key may be in flight at a time, and records with the same
    key start in ascending input index order.
  - A blocked record does not stall other keys: when a pipeline concurrency slot is open, the
    pipeline skips over unstarted records whose key is currently held and starts the lowest-index
    unstarted record whose key is free.
  - A record holds its key until it reaches its final outcome (including across retries and plugin
    queues), and releases it once when it finishes, is skipped, fails, or times out.

## 6. Cancellation

- If `runOptions.signal` is already aborted when `run()` is called, do not call `setup`, `process`,
  or `teardown` and do not schedule any timers. Resolve with `status: 'cancelled'`, every item set
  to `{ index, status: 'cancelled', record: null }`, `setupError: null`, `teardownErrors: []`, and
  `warnings: []`.
- If `runOptions.signal` aborts during `setup` or `process` (before `teardown` begins and before
  `runTimeoutMs` has fired), the pipeline immediately aborts every in-flight `setup` or `process`
  call's `ctx.signal`, stops waiting for them, keeps already-finished items as they are, marks all
  in-flight and unstarted items as `'cancelled'`, and proceeds straight to `teardown`. Cancellation
  wins even if a plugin calls `done` synchronously inside its `abort` listener.
- **Teardown exception:** Caller cancellation never aborts `teardown`. Every `teardown` call starts
  with a fresh, non-aborted `ctx.signal` (which is aborted only if that plugin's own teardown
  timeout expires). If `runOptions.signal` aborts after `teardown` has begun, `teardown` continues
  normally and overall `status` is not changed to `'cancelled'`.

## 7. Duplicate callbacks and late settlements

Every plugin hook invocation may settle at most once; the first outcome wins.

- If a hook already settled on its own (via a prior `done(...)` call or a synchronous throw), any
  further `done(...)` call — or a synchronous throw that happens after `done(...)` was already
  called — is ignored (it does not change the result or invoke the next plugin or next
  setup/teardown a second time) and records a warning with `reason: 'duplicate-callback'`.
- If a hook was already ended by the pipeline (`STEP_TIMEOUT`, `RUN_TIMEOUT`, or caller `signal`
  cancellation), any later `done(...)` call, promise resolution, or promise rejection is ignored
  and records a warning with `reason: 'late-settlement'`. Any late promise rejection must be
  handled so it never triggers an unhandled rejection.
- Each warning has `{ plugin, stage, recordIndex, reason }` (`recordIndex` is `null` for `setup`
  and `teardown`), plus `error` set to the passed/thrown/rejected error when the ignored settlement
  was a failure.
- Warnings recorded before `run()` resolves are appended to `result.warnings` and passed to
  `onWarning` (if provided). Once `run()` has resolved, `result` is no longer mutated; any later
  settlement is still passed to `onWarning` (if provided) and still cannot cause an unhandled
  rejection.

## 8. Reusability, concurrent runs, and resource cleanup

- A `Pipeline` instance may be reused across multiple `run()` calls, sequentially or concurrently.
- Each `run()` receives a unique `runId` (assigned without using wall-clock time or randomness, for
  example `run-1`, `run-2`, ...), its own per-plugin `ctx.state`, its own timers, and its own
  `concurrency` tracking. Overlapping runs on the same `Pipeline` must not interfere with each
  other's state, signals, options, or outcomes.
- When a run finishes (regardless of outcome), every timer it scheduled on `scheduler` must be
  cleared and every `'abort'` listener it attached to `runOptions.signal` must be removed.

## 9. Existing callback callers

- `runImport(plugins, records, callback)` keeps its three-argument signature and runs with default
  options (`concurrency: 1`, `onError: 'stop'`, `systemScheduler`, no timeouts). It works with
  legacy callback plugins, async plugins, and mixes of both. It calls `callback` exactly once:
  - On `status === 'completed'`, `callback(null, output)` where `output` contains the `'ok'`
    records in input order (omitting `'skipped'` records).
  - If configuration is invalid, or on any other status, `callback(err)` with the first
    `PipelineError` in this order: `setupError.error`, else the first item `error` in input order,
    else `teardownErrors[0].error`.
- `importCatalog(rows, callback)` in `src/catalog.ts` and the built-in plugins in `src/builtins.ts`
  must keep their existing exports and behaviour.
