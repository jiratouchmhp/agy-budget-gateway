import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import {
  createPipeline,
  createPriceNormalizer,
  importCatalog,
  PipelineError,
  runImport,
} from '../src/index.ts';
import type {
  CatalogSummary,
  ImportRecord,
  PipelineWarning,
  Plugin,
  TimerScheduler,
} from '../src/index.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(turns = 32): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

interface Tracked<T> {
  readonly settled: boolean;
  promise: Promise<T>;
  assertSettled(label: string): Promise<T>;
}

function track<T>(promise: Promise<T>): Tracked<T> {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return {
    get settled() {
      return settled;
    },
    promise,
    assertSettled(label: string) {
      assert.equal(settled, true, label);
      return promise;
    },
  };
}

async function settle<T>(promise: Promise<T>, label: string): Promise<T> {
  const tracked = track(promise);
  await flush();
  return tracked.assertSettled(label);
}

const TEST_TIMEOUT = { timeout: 2_000 };

interface FakeScheduler extends TimerScheduler {
  readonly activeCount: number;
  readonly totalScheduled: number;
  advance(ms: number): Promise<void>;
}

function createFakeScheduler(startAt = 1_000, opts: { reverseTies?: boolean } = {}): FakeScheduler {
  let current = startAt;
  let nextId = 1;
  let scheduled = 0;
  const timers = new Map<number, { at: number; seq: number; fn: () => void }>();

  const popNextDue = (until: number) => {
    let best: { id: number; at: number; seq: number; fn: () => void } | null = null;
    for (const [id, entry] of timers) {
      if (entry.at > until) continue;
      const betterSeq = opts.reverseTies ? entry.seq > (best?.seq ?? -1) : entry.seq < (best?.seq ?? Infinity);
      if (!best || entry.at < best.at || (entry.at === best.at && betterSeq)) {
        best = { id, ...entry };
      }
    }
    if (!best) return null;
    timers.delete(best.id);
    return best;
  };

  return {
    get activeCount() {
      return timers.size;
    },
    get totalScheduled() {
      return scheduled;
    },
    now() {
      return current;
    },
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      scheduled += 1;
      timers.set(id, { at: current + ms, seq: id, fn });
      return id;
    },
    clearTimeout(handle: unknown) {
      if (typeof handle === 'number') {
        timers.delete(handle);
      }
    },
    async advance(ms: number) {
      const target = current + ms;
      while (true) {
        await flush();
        const due = popNextDue(target);
        if (!due) break;
        current = due.at;
        due.fn();
      }
      current = target;
      await flush();
    },
  };
}

function runImportPromise(plugins: Plugin[], records: ImportRecord[]): Promise<ImportRecord[]> {
  let resolve!: (value: ImportRecord[]) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<ImportRecord[]>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  let calls = 0;
  runImport(plugins, records, (err, out) => {
    calls += 1;
    if (calls > 1) {
      throw new Error(`runImport callback called ${calls} times`);
    }
    if (err !== null && err !== undefined) reject(err);
    else resolve(out ?? []);
  });
  return promise;
}

test('mixes legacy callback and async plugins with this binding', TEST_TIMEOUT, async () => {
  const scheduler = createFakeScheduler();
  const seenAfterSkip: unknown[] = [];

  class TagPlugin {
    name = 'tagger';
    prefix: string;
    constructor(prefix: string) {
      this.prefix = prefix;
    }
    async process(record: ImportRecord, _ctx: unknown, _extra: unknown) {
      // AsyncFunction with 3 declared parameters must still be treated as async.
      return { ...record, tag: `${this.prefix}:${String(record.id)}` };
    }
  }

  const restCallback = {
    name: 'rest-cb',
    mode: 'callback' as const,
    process(...args: unknown[]) {
      const record = args[0] as ImportRecord;
      const done = args[2] as (err: unknown, val?: ImportRecord | null) => void;
      scheduler.setTimeout(() => done(null, { ...record, fromRest: true }), 5);
    },
  } as unknown as Plugin;

  const explicitAsyncThreeArgs = {
    name: 'three-arg-async',
    mode: 'async' as const,
    process(record: ImportRecord, _ctx: unknown, _unused: unknown) {
      seenAfterSkip.push(record.id);
      return Promise.resolve({ ...record, checked: true });
    },
  } as unknown as Plugin;

  const skipEven: Plugin = {
    name: 'skip-even',
    process(record) {
      return Number(record.id) % 2 === 0 ? null : record;
    },
  };

  const legacyWithThis = createPriceNormalizer('JPY');
  const pipeline = createPipeline(
    [legacyWithThis, new TagPlugin('cat') as unknown as Plugin, restCallback, skipEven, explicitAsyncThreeArgs],
    { scheduler, onError: 'continue', runTimeoutMs: 50 },
  );

  const runPromise = track(
    pipeline.run([
      { id: 1, price: '10' },
      { id: 2, price: '20' },
    ]),
  );
  await scheduler.advance(50);
  const result = await runPromise.assertSettled('mixed plugin run should finish');

  assert.equal(result.status, 'completed');
  assert.equal(result.items[0].status, 'ok');
  assert.deepEqual(result.items[0].record, {
    id: 1,
    price: '10',
    priceCents: 1000,
    currency: 'JPY',
    tag: 'cat:1',
    fromRest: true,
    checked: true,
  });
  assert.equal(result.items[1].status, 'skipped');
  assert.equal(result.items[1].record, null);
  assert.deepEqual(seenAfterSkip, [1]);

  // Returning undefined, an array, or a non-plain object (such as Date) fails with PLUGIN_ERROR.
  const badReturns = createPipeline(
    [
      {
        name: 'bad-return',
        process(record, _ctx, done) {
          if (record.kind === 'undef') done(null);
          else if (record.kind === 'date') done(null, new Date(0) as unknown as ImportRecord);
          else done(null, ['not', 'a', 'record'] as unknown as ImportRecord);
        },
      },
    ],
    { onError: 'continue' },
  );
  const badRes = await settle(
    badReturns.run([{ kind: 'undef' }, { kind: 'array' }, { kind: 'date' }]),
    'invalid return run should settle',
  );
  assert.equal(badRes.status, 'failed');
  assert.equal(badRes.items[0].status, 'error');
  assert.equal(badRes.items[0].error?.code, 'PLUGIN_ERROR');
  assert.equal(badRes.items[1].status, 'error');
  assert.equal(badRes.items[1].error?.code, 'PLUGIN_ERROR');
  assert.equal(badRes.items[2].status, 'error');
  assert.equal(badRes.items[2].error?.code, 'PLUGIN_ERROR');

  // Null-prototype records (Object.create(null)) are accepted and deep-cloned.
  const nullProtoReturned = Object.assign(Object.create(null) as ImportRecord, {
    id: 7,
    nested: { ok: true },
  });
  const nullProtoCb = Object.assign(Object.create(null) as ImportRecord, {
    id: 8,
    nested: { ok: true },
  });
  const nullProtoRes = await settle(
    createPipeline([
      {
        name: 'null-proto-async',
        process(record) {
          return record.id === 7 ? nullProtoReturned : record;
        },
      },
      {
        name: 'null-proto-cb',
        process(record, _ctx, done) {
          if (record.id === 8) {
            done(null, nullProtoCb);
            (nullProtoCb.nested as { ok: boolean }).ok = false;
            return;
          }
          done(null, record);
        },
      },
    ]).run([{ id: 7 }, { id: 8 }]),
    'null-prototype record run should settle',
  );
  assert.equal(nullProtoRes.status, 'completed');
  assert.equal(nullProtoRes.items[0].status, 'ok');
  assert.equal(nullProtoRes.items[1].status, 'ok');
  assert.ok(nullProtoRes.items[0].record !== null);
  assert.ok(nullProtoRes.items[1].record !== null);
  assert.ok(
    Object.getPrototypeOf(nullProtoRes.items[0].record) === Object.prototype ||
      Object.getPrototypeOf(nullProtoRes.items[0].record) === null,
  );
  assert.notEqual(nullProtoRes.items[0].record.nested, nullProtoReturned.nested);
  assert.deepEqual({ ...nullProtoRes.items[0].record }, { id: 7, nested: { ok: true } });
  assert.deepEqual({ ...nullProtoRes.items[1].record }, { id: 8, nested: { ok: true } });

  // Callback hook return values are ignored, and rejected thenables do not trigger unhandledRejection.
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const cbScheduler = createFakeScheduler();
    const cbThenablePlugin = {
      name: 'cb-returns-thenable',
      setup(_ctx: unknown, done: (err: unknown) => void) {
        done(null);
        return Promise.reject(new Error('ignored-setup-rejection'));
      },
      process(
        record: ImportRecord,
        _ctx: unknown,
        done: (err: unknown, val?: ImportRecord | null) => void,
      ) {
        if (record.id === 1) {
          done(null, { id: 1, fromDone: true });
          return Promise.reject(new Error('ignored-process-rejection'));
        }
        if (record.id === 2) {
          cbScheduler.setTimeout(() => done(null, { id: 2, fromDone: true }), 5);
          const customRejected = Promise.reject(new Error('ignored-custom-thenable'));
          return {
            then(onFulfilled?: unknown, onRejected?: unknown) {
              return customRejected.then(
                onFulfilled as ((v: unknown) => unknown) | undefined,
                onRejected as ((e: unknown) => unknown) | undefined,
              );
            },
          };
        }
        done(null, { id: 3, fromDone: true });
        return Promise.resolve({ id: 3, fromReturn: true });
      },
      teardown(_ctx: unknown, done: (err: unknown) => void) {
        done(null);
        return Promise.reject(new Error('ignored-teardown-rejection'));
      },
    } as unknown as Plugin;

    const cbRun = track(
      createPipeline([cbThenablePlugin], { scheduler: cbScheduler }).run([
        { id: 1 },
        { id: 2 },
        { id: 3 },
      ]),
    );
    await cbScheduler.advance(5);
    const cbRes = await cbRun.assertSettled('callback thenable run should settle');
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(cbRes.status, 'completed');
    assert.deepEqual(
      cbRes.items.map((item) => item.record),
      [
        { id: 1, fromDone: true },
        { id: 2, fromDone: true },
        { id: 3, fromDone: true },
      ],
    );
    assert.deepEqual(cbRes.warnings, []);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('keeps input order while bounding concurrency', TEST_TIMEOUT, async () => {
  const started: number[] = [];
  const gates = Array.from({ length: 5 }, () => deferred<ImportRecord | null>());
  let inFlight = 0;
  let maxInFlight = 0;
  const stageLog: string[] = [];

  const first: Plugin = {
    name: 'first',
    async process(record, ctx) {
      started.push(ctx.recordIndex);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      stageLog.push(`first:${ctx.recordIndex}`);
      return gates[ctx.recordIndex].promise;
    },
  };
  const second: Plugin = {
    name: 'second',
    async process(record, ctx) {
      stageLog.push(`second:${ctx.recordIndex}`);
      inFlight -= 1;
      return { ...record, step2: true };
    },
  };

  const pipeline = createPipeline([first, second], { concurrency: 2 });
  const runPromise = pipeline.run([0, 1, 2, 3, 4].map((id) => ({ id })));
  await flush();

  assert.deepEqual(started, [0, 1]);
  assert.equal(maxInFlight, 2);

  // Finish record 1 before record 0.
  gates[1].resolve({ id: 1, done: true });
  await flush();
  assert.deepEqual(started, [0, 1, 2]);
  assert.equal(maxInFlight, 2);

  // Skip record 2 (decrement inFlight since second will not run).
  inFlight -= 1;
  gates[2].resolve(null);
  await flush();
  assert.deepEqual(started, [0, 1, 2, 3]);

  gates[3].resolve({ id: 3, done: true });
  gates[0].resolve({ id: 0, done: true });
  await flush();
  assert.deepEqual(started, [0, 1, 2, 3, 4]);

  gates[4].resolve({ id: 4, done: true });
  const result = await settle(runPromise, 'concurrency run should settle');

  assert.equal(result.status, 'completed');
  assert.equal(maxInFlight, 2);
  assert.deepEqual(
    result.items.map((item) => ({ index: item.index, status: item.status, id: item.record?.id ?? null })),
    [
      { index: 0, status: 'ok', id: 0 },
      { index: 1, status: 'ok', id: 1 },
      { index: 2, status: 'skipped', id: null },
      { index: 3, status: 'ok', id: 3 },
      { index: 4, status: 'ok', id: 4 },
    ],
  );
  // Within every non-skipped record, first ran before second.
  for (const idx of [0, 1, 3, 4]) {
    assert.ok(stageLog.indexOf(`first:${idx}`) < stageLog.indexOf(`second:${idx}`));
  }
});

test('validates configuration and rejects invalid options', TEST_TIMEOUT, async () => {
  const okPlugin: Plugin = { name: 'ok', process: (r) => r };
  const expectInvalid = (fn: () => unknown, label: string) => {
    assert.throws(
      fn,
      (err: unknown) => err instanceof PipelineError && err.code === 'INVALID_CONFIG',
      label,
    );
  };

  expectInvalid(() => createPipeline('nope' as unknown as Plugin[]), 'non-array plugins');
  expectInvalid(() => createPipeline([{ name: '', process: (r) => r }]), 'empty name');
  expectInvalid(() => createPipeline([{ name: '   ', process: (r) => r }]), 'whitespace name');
  expectInvalid(() => createPipeline([okPlugin, { name: 'ok', process: (r) => r }]), 'duplicate name');
  expectInvalid(() => createPipeline([{ name: 'a' } as unknown as Plugin]), 'missing process');
  expectInvalid(
    () => createPipeline([{ name: 'a', process: (r) => r, mode: 'other' as 'async' }]),
    'bad mode',
  );
  for (const concurrency of [0, -2, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expectInvalid(() => createPipeline([okPlugin], { concurrency }), `concurrency ${concurrency}`);
  }
  for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expectInvalid(() => createPipeline([okPlugin], { stepTimeoutMs: timeout }), `step ${timeout}`);
    expectInvalid(() => createPipeline([okPlugin], { runTimeoutMs: timeout }), `run ${timeout}`);
    expectInvalid(() => createPipeline([okPlugin], { teardownTimeoutMs: timeout }), `td ${timeout}`);
  }
  expectInvalid(
    () => createPipeline([okPlugin], { onError: 'ignore' as 'stop' }),
    'bad onError',
  );

  // Invalid runOptions reject without calling any plugin or scheduling any timer.
  const scheduler = createFakeScheduler();
  let called = false;
  const guarded = createPipeline(
    [
      {
        name: 'spy',
        setup() {
          called = true;
        },
        process(r) {
          called = true;
          return r;
        },
      },
    ],
    { scheduler, runTimeoutMs: 50 },
  );
  await assert.rejects(
    () => settle(guarded.run([], { concurrency: 0 }), 'invalid concurrency should reject'),
    (err: unknown) => err instanceof PipelineError && err.code === 'INVALID_CONFIG',
  );
  await assert.rejects(
    () => settle(guarded.run([], { stepTimeoutMs: -5 }), 'invalid stepTimeoutMs should reject'),
    (err: unknown) => err instanceof PipelineError && err.code === 'INVALID_CONFIG',
  );
  await assert.rejects(
    () =>
      settle(
        guarded.run('not-array' as unknown as ImportRecord[]),
        'non-array records should reject',
      ),
    (err: unknown) => err instanceof PipelineError && err.code === 'INVALID_CONFIG',
  );
  assert.equal(called, false);
  assert.equal(scheduler.totalScheduled, 0);

  // Empty plugin list is valid and still deep-clones records.
  const empty = createPipeline([]);
  const input = [{ id: 1, nested: { a: 1 } }];
  const res = await settle(empty.run(input), 'empty plugin run should settle');
  assert.equal(res.status, 'completed');
  assert.deepEqual(res.items[0].record, { id: 1, nested: { a: 1 } });
  assert.notEqual(res.items[0].record?.nested, input[0].nested);
});

test('snapshots inputs and clones records across boundaries', TEST_TIMEOUT, async () => {
  const gate = deferred<void>();
  const plugins: Plugin[] = [
    {
      name: 'first',
      process(record, _ctx, done) {
        (record.tags as string[]).push('from-first');
        const out = { ...record, nested: { count: 1 } };
        done(null, out);
        // Synchronous mutation immediately after done must not leak.
        out.nested.count = 999;
        (out.tags as string[]).push('mutated-after-done');
      },
    },
    {
      name: 'second',
      async process(record) {
        await gate.promise;
        return record;
      },
    },
  ];
  const options = { concurrency: 2 };
  const { run } = createPipeline(plugins, options);

  // Mutate caller's plugins array and options object after createPipeline.
  plugins.push({
    name: 'injected',
    process() {
      throw new Error('should not run');
    },
  });
  options.concurrency = 0;

  const originalRecord: ImportRecord = { id: 1, tags: ['orig'] };
  const records: ImportRecord[] = [originalRecord];
  const runPromise = run(records);

  // Mutate caller's records array and original record while run is in flight.
  records.push({ id: 2, tags: ['extra'] });
  (originalRecord.tags as string[]).push('caller-mutated');

  gate.resolve();
  const result = await settle(runPromise, 'snapshot run should settle');

  assert.equal(result.status, 'completed');
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.items[0].record, {
    id: 1,
    tags: ['orig', 'from-first'],
    nested: { count: 1 },
  });
  assert.deepEqual(originalRecord.tags, ['orig', 'caller-mutated']);

  // Input records must be deep-cloned synchronously when run() is called, including while an async
  // setup() is pending or while a later record waits behind concurrency: 1.
  const setupGate = deferred<void>();
  const firstRecordGate = deferred<void>();
  const rec0: ImportRecord = { id: 10, tags: ['a'] };
  const rec1: ImportRecord = { id: 11, tags: ['b'] };
  const asyncSetupPipeline = createPipeline(
    [
      {
        name: 'with-setup',
        async setup() {
          await setupGate.promise;
        },
        async process(record) {
          if (record.id === 10) await firstRecordGate.promise;
          return record;
        },
      },
    ],
    { concurrency: 1 },
  );
  const setupRun = asyncSetupPipeline.run([rec0, rec1]);
  (rec0.tags as string[]).push('during-setup');
  (rec1.tags as string[]).push('during-setup');

  setupGate.resolve();
  await flush();
  (rec1.tags as string[]).push('while-queued');

  firstRecordGate.resolve();
  const setupRes = await settle(setupRun, 'async-setup snapshot run should settle');
  assert.equal(setupRes.status, 'completed');
  assert.deepEqual(setupRes.items[0].record, { id: 10, tags: ['a'] });
  assert.deepEqual(setupRes.items[1].record, { id: 11, tags: ['b'] });
});

test('runs setup in order and teardown in reverse order', TEST_TIMEOUT, async () => {
  const events: string[] = [];
  const scheduler = createFakeScheduler();
  let activeSetup = 0;
  let activeTeardown = 0;
  let teardownDone = false;

  const make = (name: string, delay: number): Plugin => ({
    name,
    async setup() {
      activeSetup += 1;
      assert.equal(activeSetup, 1, 'setup must not overlap');
      events.push(`setup-start:${name}`);
      await new Promise<void>((r) => scheduler.setTimeout(r, delay));
      events.push(`setup-end:${name}`);
      activeSetup -= 1;
      return 'ignored-value' as unknown as void;
    },
    async process(r) {
      return r;
    },
    async teardown() {
      activeTeardown += 1;
      assert.equal(activeTeardown, 1, 'teardown must not overlap');
      events.push(`td-start:${name}`);
      await new Promise<void>((r) => scheduler.setTimeout(r, delay));
      events.push(`td-end:${name}`);
      activeTeardown -= 1;
      if (name === 'A') teardownDone = true;
      return 'ignored-value' as unknown as void;
    },
  });

  const pipeline = createPipeline([make('A', 30), make('B', 10), make('C', 20)], { scheduler });
  const runPromise = track(
    pipeline.run([]).then((res) => {
      assert.equal(teardownDone, true, 'run must wait for teardown before resolving');
      return res;
    }),
  );

  await scheduler.advance(110);
  assert.equal(runPromise.settled, false);
  await scheduler.advance(10);
  const result = await runPromise.assertSettled('setup/teardown run should settle at t=120');

  assert.equal(result.status, 'completed');
  assert.deepEqual(result.items, []);
  assert.deepEqual(events, [
    'setup-start:A',
    'setup-end:A',
    'setup-start:B',
    'setup-end:B',
    'setup-start:C',
    'setup-end:C',
    'td-start:C',
    'td-end:C',
    'td-start:B',
    'td-end:B',
    'td-start:A',
    'td-end:A',
  ]);
});

test('tears down only plugins whose setup finished', TEST_TIMEOUT, async () => {
  const events: string[] = [];
  const rootCause = new Error('connect refused');

  const plugins: Plugin[] = [
    {
      name: 'A',
      setup() {
        events.push('setup:A');
      },
      process(r) {
        events.push('process:A');
        return r;
      },
      teardown() {
        events.push('td:A');
      },
    },
    {
      name: 'B',
      // No setup hook: counts as set up when reached.
      process(r) {
        events.push('process:B');
        return r;
      },
      teardown() {
        events.push('td:B');
      },
    },
    {
      name: 'C',
      async setup() {
        events.push('setup:C');
        throw rootCause;
      },
      process(r) {
        events.push('process:C');
        return r;
      },
      teardown() {
        events.push('td:C');
      },
    },
    {
      name: 'D',
      setup() {
        events.push('setup:D');
      },
      process(r) {
        return r;
      },
      teardown() {
        events.push('td:D');
      },
    },
  ];

  const result = await settle(
    createPipeline(plugins).run([{ id: 1 }, { id: 2 }]),
    'setup failure run should settle',
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.setupError?.plugin, 'C');
  assert.equal(result.setupError?.stage, 'setup');
  assert.equal(result.setupError?.error.code, 'PLUGIN_ERROR');
  assert.equal(result.setupError?.error.cause, rootCause);
  assert.deepEqual(events, ['setup:A', 'setup:C', 'td:B', 'td:A']);
  assert.deepEqual(
    result.items.map((item) => ({ index: item.index, status: item.status, record: item.record })),
    [
      { index: 0, status: 'cancelled', record: null },
      { index: 1, status: 'cancelled', record: null },
    ],
  );
  assert.equal(result.teardownErrors.length, 0);
});

test('continues remaining teardowns after a teardown fails', TEST_TIMEOUT, async () => {
  const order: string[] = [];
  const errC = new Error('close C failed');
  const errB = new Error('close B failed');

  const plugins: Plugin[] = [
    {
      name: 'A',
      process: (r) => r,
      async teardown() {
        order.push('A');
      },
    },
    {
      name: 'B',
      process: (r) => r,
      teardown(_ctx, _done) {
        order.push('B');
        throw errB;
      },
    },
    {
      name: 'C',
      process: (r) => r,
      teardown(_ctx, done) {
        order.push('C');
        done(errC);
      },
    },
  ];

  const result = await settle(
    createPipeline(plugins).run([{ id: 1 }]),
    'teardown failure run should settle',
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.items[0].status, 'ok');
  assert.deepEqual(order, ['C', 'B', 'A']);
  assert.equal(result.teardownErrors.length, 2);
  assert.equal(result.teardownErrors[0].plugin, 'C');
  assert.equal(result.teardownErrors[0].error.cause, errC);
  assert.equal(result.teardownErrors[1].plugin, 'B');
  assert.equal(result.teardownErrors[1].error.cause, errB);
});

test('stops starting work and drains in-flight steps on stop error', TEST_TIMEOUT, async () => {
  // Case 1: r0 fails in p1 while r1 is in p1 (p2 remains). Must wait for r1 before teardown, not call p2.
  const r0Gate = deferred<ImportRecord>();
  const r1Gate = deferred<ImportRecord>();
  let r1Signal: AbortSignal | undefined;
  let r1P2Called = false;
  const startedP1: number[] = [];
  let teardownStarted = false;

  const p1: Plugin = {
    name: 'p1',
    async process(record, ctx) {
      startedP1.push(ctx.recordIndex);
      if (ctx.recordIndex === 0) return r0Gate.promise;
      if (ctx.recordIndex === 1) {
        r1Signal = ctx.signal;
        return r1Gate.promise;
      }
      return record;
    },
    teardown() {
      teardownStarted = true;
    },
  };
  const p2: Plugin = {
    name: 'p2',
    async process(record, ctx) {
      if (ctx.recordIndex === 1) r1P2Called = true;
      return record;
    },
  };

  const run1 = createPipeline([p1, p2], { concurrency: 2, onError: 'stop' }).run([
    { id: 0 },
    { id: 1 },
    { id: 2 },
    { id: 3 },
  ]);
  await flush();
  assert.deepEqual(startedP1, [0, 1]);

  r0Gate.reject(new Error('r0 boom'));
  await flush();
  assert.equal(r1Signal?.aborted, true, 'sibling signal should be aborted on stop');
  assert.equal(teardownStarted, false, 'teardown must wait for in-flight p1 to finish');
  assert.deepEqual(startedP1, [0, 1], 'unstarted records must not start');

  r1Gate.resolve({ id: 1, done: true });
  const res1 = await settle(run1, 'stop run should settle after draining r1');
  assert.equal(teardownStarted, true);
  assert.equal(r1P2Called, false, 'r1 must not advance to p2 after stop');
  assert.equal(res1.status, 'failed');
  assert.equal(res1.items[0].status, 'error');
  assert.equal(res1.items[1].status, 'cancelled');
  assert.equal(res1.items[2].status, 'cancelled');
  assert.equal(res1.items[3].status, 'cancelled');

  // Case 2: in-flight record on the last plugin finishes ok, skipped, or error.
  const fail0 = deferred<ImportRecord>();
  const lastOk = deferred<ImportRecord | null>();
  const lastSkip = deferred<ImportRecord | null>();
  const lastErr = deferred<ImportRecord | null>();
  const single: Plugin = {
    name: 'only',
    async process(_record, ctx) {
      if (ctx.recordIndex === 0) return fail0.promise;
      if (ctx.recordIndex === 1) return lastOk.promise;
      if (ctx.recordIndex === 2) return lastSkip.promise;
      return lastErr.promise;
    },
  };
  const run2 = createPipeline([single], { concurrency: 4, onError: 'stop' }).run([
    { id: 0 },
    { id: 1 },
    { id: 2 },
    { id: 3 },
    { id: 4 },
  ]);
  await flush();
  fail0.reject(new Error('first'));
  await flush();
  lastOk.resolve({ id: 1, ok: true });
  lastSkip.resolve(null);
  lastErr.reject(new Error('fourth'));
  const res2 = await settle(run2, 'stop run should settle after draining all in-flight records');
  assert.deepEqual(
    res2.items.map((item) => item.status),
    ['error', 'ok', 'skipped', 'error', 'cancelled'],
  );
  assert.deepEqual(res2.items[1].record, { id: 1, ok: true });
});

test('keeps processing remaining records on continue error', TEST_TIMEOUT, async () => {
  const gate0 = deferred<ImportRecord | null>();
  const gate1 = deferred<ImportRecord | null>();
  let sig1: AbortSignal | undefined;
  const spoof = new PipelineError('CANCELLED', 'fake cancel');

  const plugin: Plugin = {
    name: 'worker',
    async process(record, ctx) {
      if (ctx.recordIndex === 0) return gate0.promise;
      if (ctx.recordIndex === 1) {
        sig1 = ctx.signal;
        return gate1.promise;
      }
      if (ctx.recordIndex === 2) throw spoof;
      if (ctx.recordIndex === 3) return null;
      return { ...record, ok: true };
    },
  };

  const runPromise = createPipeline([plugin], { concurrency: 2, onError: 'continue' }).run([
    { id: 0 },
    { id: 1 },
    { id: 2 },
    { id: 3 },
    { id: 4 },
  ]);
  await flush();

  gate0.reject('raw-string-error');
  await flush();
  assert.equal(sig1?.aborted, false, 'sibling signal must stay active under continue');

  gate1.resolve({ id: 1, ok: true });
  const result = await settle(runPromise, 'continue run should settle');

  assert.equal(result.status, 'failed');
  assert.deepEqual(
    result.items.map((item) => item.status),
    ['error', 'ok', 'error', 'skipped', 'ok'],
  );
  assert.equal(result.items[0].error?.code, 'PLUGIN_ERROR');
  assert.equal(result.items[0].error?.cause, 'raw-string-error');
  assert.equal(result.items[0].plugin, 'worker');
  assert.equal(result.items[0].error?.recordIndex, 0);
  // Spoofed PipelineError must still be wrapped as PLUGIN_ERROR.
  assert.equal(result.items[2].error?.code, 'PLUGIN_ERROR');
  assert.equal(result.items[2].error?.cause, spoof);
});

test('enforces per-step timeout per plugin call without aborting siblings', TEST_TIMEOUT, async () => {
  const scheduler = createFakeScheduler();
  let sig0P2: AbortSignal | undefined;
  let sig1P1: AbortSignal | undefined;

  const p1: Plugin = {
    name: 'p1',
    process(record, ctx, done) {
      if (ctx.recordIndex === 0) {
        scheduler.setTimeout(() => done(null, { ...record, p1: true }), 40);
      } else {
        sig1P1 = ctx.signal;
        // Try to sneak in a success synchronously inside the abort listener.
        ctx.signal.addEventListener('abort', () => {
          done(null, { ...record, sneaked: true });
        });
      }
    },
  };
  const p2: Plugin = {
    name: 'p2',
    process(record, ctx, done) {
      // Total record 0 time = 40 + 40 = 80 > stepTimeoutMs (50), still succeeds.
      sig0P2 = ctx.signal;
      scheduler.setTimeout(() => done(null, { ...record, p2: true }), 40);
    },
  };

  const runPromise = track(
    createPipeline([p1, p2], {
      scheduler,
      concurrency: 2,
      onError: 'continue',
      stepTimeoutMs: 50,
    }).run([{ id: 0 }, { id: 1 }]),
  );

  await scheduler.advance(50);
  assert.equal(sig1P1?.aborted, true);
  assert.equal(sig0P2?.aborted, false, 'active sibling signal must stay un-aborted');
  await scheduler.advance(40);
  const result = await runPromise.assertSettled('step timeout run should settle');

  assert.equal(result.status, 'failed');
  assert.equal(result.items[0].status, 'ok');
  assert.deepEqual(result.items[0].record, { id: 0, p1: true, p2: true });
  assert.equal(result.items[1].status, 'timed_out');
  assert.equal(result.items[1].error?.code, 'STEP_TIMEOUT');
  assert.equal(result.items[1].plugin, 'p1');

  // STEP_TIMEOUT counts as a failure for onError: 'stop'.
  let startedThird = false;
  const stopSched = createFakeScheduler();
  const stopRun = track(
    createPipeline(
      [
        {
          name: 'slow',
          process(r, ctx, done) {
            if (ctx.recordIndex === 1) startedThird = true;
            if (ctx.recordIndex === 0) return; // hangs until stepTimeout
            done(null, r);
          },
        },
      ],
      { scheduler: stopSched, concurrency: 1, onError: 'stop', stepTimeoutMs: 25 },
    ).run([{ id: 0 }, { id: 1 }]),
  );
  await stopSched.advance(25);
  const stopRes = await stopRun.assertSettled('stop step timeout run should settle');
  assert.equal(startedThird, false);
  assert.equal(stopRes.items[0].status, 'timed_out');
  assert.equal(stopRes.items[1].status, 'cancelled');
  assert.equal(stopRes.status, 'failed');

  // STEP_TIMEOUT during setup tears down earlier plugins and sets setupError.
  const tdRan: string[] = [];
  const setupSched = createFakeScheduler();
  const setupRun = track(
    createPipeline(
      [
        { name: 'A', setup: () => {}, process: (r) => r, teardown: () => { tdRan.push('A'); } },
        { name: 'B', setup: (_ctx, _done) => {}, process: (r) => r, teardown: () => { tdRan.push('B'); } },
      ],
      { scheduler: setupSched, stepTimeoutMs: 30 },
    ).run([{ id: 0 }]),
  );
  await setupSched.advance(30);
  const setupRes = await setupRun.assertSettled('setup step timeout run should settle');
  assert.equal(setupRes.status, 'failed');
  assert.equal(setupRes.setupError?.plugin, 'B');
  assert.equal(setupRes.setupError?.error.code, 'STEP_TIMEOUT');
  assert.deepEqual(tdRan, ['A']);
  assert.equal(setupRes.items[0].status, 'cancelled');
});

test('enforces shared run timeout across setup and process', TEST_TIMEOUT, async () => {
  const scheduler = createFakeScheduler();
  let tdCalled = false;

  const p1: Plugin = {
    name: 'p1',
    setup(_ctx, done) {
      scheduler.setTimeout(() => done(null), 40);
    },
    process(record, ctx, done) {
      if (ctx.recordIndex === 0) {
        scheduler.setTimeout(() => done(null, { ...record, p1: true }), 10);
      } else {
        scheduler.setTimeout(() => done(null, { ...record, p1: true }), 30);
      }
    },
    teardown() {
      tdCalled = true;
    },
  };
  const p2: Plugin = {
    name: 'p2',
    process(record, ctx, done) {
      if (ctx.recordIndex === 0) {
        // Finishes at t=40+10+10=60.
        scheduler.setTimeout(() => done(null, { ...record, p2: true }), 10);
      } else {
        // Starts at t=60+30=90; stepTimeout is 60 (t=150), runTimeout is 100 (fires first).
        // Never calls done even if ignored.
      }
    },
  };

  let settled = false;
  const runPromise = createPipeline([p1, p2], {
    scheduler,
    concurrency: 1,
    stepTimeoutMs: 60,
    runTimeoutMs: 100,
  })
    .run([{ id: 0 }, { id: 1 }, { id: 2 }])
    .then((res) => {
      settled = true;
      return res;
    });

  await scheduler.advance(99);
  assert.equal(settled, false);
  await scheduler.advance(1);
  assert.equal(settled, true);
  assert.equal(tdCalled, true);

  const res = await runPromise;
  assert.equal(res.status, 'timed_out');
  assert.equal(res.items[0].status, 'ok');
  assert.equal(res.items[1].status, 'timed_out');
  assert.equal(res.items[1].error?.code, 'RUN_TIMEOUT');
  assert.equal(res.items[1].plugin, 'p2');
  assert.equal(res.items[2].status, 'timed_out');
  assert.equal(res.items[2].error?.code, 'RUN_TIMEOUT');
  assert.equal(res.items[2].plugin, undefined);

  // runTimeoutMs during setup stops immediately and tears down earlier plugins.
  const tdSetup: string[] = [];
  const s2 = createFakeScheduler();
  const r2 = track(
    createPipeline(
      [
        { name: 'A', setup: () => {}, process: (r) => r, teardown: () => { tdSetup.push('A'); } },
        { name: 'B', setup: (_ctx, _done) => {}, process: (r) => r, teardown: () => { tdSetup.push('B'); } },
      ],
      { scheduler: s2, runTimeoutMs: 20, stepTimeoutMs: 100 },
    ).run([{ id: 0 }]),
  );
  await s2.advance(20);
  const res2 = await r2.assertSettled('setup runTimeout should settle');
  assert.equal(res2.status, 'timed_out');
  assert.equal(res2.setupError?.plugin, 'B');
  assert.equal(res2.setupError?.error.code, 'RUN_TIMEOUT');
  assert.equal(res2.items[0].status, 'timed_out');
  assert.equal(res2.items[0].error?.code, 'RUN_TIMEOUT');
  assert.deepEqual(tdSetup, ['A']);

  // Exact timestamp tie between stepTimeoutMs and runTimeoutMs: runTimeoutMs wins even if step timer fires first.
  const s3 = createFakeScheduler(0, { reverseTies: true });
  const r3 = track(
    createPipeline(
      [
        {
          name: 'A',
          setup(_ctx, done) {
            s3.setTimeout(() => done(null), 40);
          },
          process(_r, _ctx, _done) {},
        },
      ],
      { scheduler: s3, runTimeoutMs: 100, stepTimeoutMs: 60 },
    ).run([{ id: 0 }]),
  );
  await s3.advance(100);
  const res3 = await r3.assertSettled('tie-break run should settle');
  assert.equal(res3.status, 'timed_out');
  assert.equal(res3.items[0].status, 'timed_out');
  assert.equal(res3.items[0].error?.code, 'RUN_TIMEOUT');
  assert.equal(s3.activeCount, 0);
});

test('gives teardown its own timeout outside the run deadline', TEST_TIMEOUT, async () => {
  // Case 1: process finishes at t=90, teardown takes 30ms (finishes at 120 > runTimeoutMs 100) -> completed.
  const s1 = createFakeScheduler();
  const p1 = createPipeline(
    [
      {
        name: 'A',
        process(r, _ctx, done) {
          s1.setTimeout(() => done(null, r), 90);
        },
        teardown(_ctx, done) {
          s1.setTimeout(() => done(null), 30);
        },
      },
    ],
    { scheduler: s1, runTimeoutMs: 100, stepTimeoutMs: 100 },
  );
  const r1 = track(p1.run([{ id: 1 }]));
  await s1.advance(120);
  assert.equal((await r1.assertSettled('teardown after runTimeout should settle')).status, 'completed');

  // Case 2: teardown inherits stepTimeoutMs when teardownTimeoutMs is omitted; earlier plugin gets fresh signal.
  const s2 = createFakeScheduler();
  let bTdSignal: AbortSignal | undefined;
  let aTdSignal: AbortSignal | undefined;
  const r2 = track(
    createPipeline(
      [
        {
          name: 'A',
          process: (r) => r,
          teardown(ctx, done) {
            aTdSignal = ctx.signal;
            assert.equal(ctx.signal.aborted, false);
            done(null);
          },
        },
        {
          name: 'B',
          process: (r) => r,
          teardown(ctx, _done) {
            bTdSignal = ctx.signal;
            // hangs past 40ms
          },
        },
      ],
      { scheduler: s2, stepTimeoutMs: 40 },
    ).run([{ id: 1 }]),
  );
  await s2.advance(40);
  const res2 = await r2.assertSettled('teardown fallback timeout should settle');
  assert.equal(bTdSignal?.aborted, true);
  assert.equal(aTdSignal?.aborted, false);
  assert.equal(res2.status, 'failed');
  assert.equal(res2.teardownErrors.length, 1);
  assert.equal(res2.teardownErrors[0].plugin, 'B');
  assert.equal(res2.teardownErrors[0].error.code, 'STEP_TIMEOUT');

  // Case 3: teardownTimeoutMs: 120 overrides stepTimeoutMs: 40, and null disables teardown timeout.
  const s3 = createFakeScheduler();
  const slowTd: Plugin = {
    name: 'slow-td',
    process: (r) => r,
    teardown(_ctx, done) {
      s3.setTimeout(() => done(null), 100);
    },
  };
  const pipe3 = createPipeline([slowTd], { scheduler: s3, stepTimeoutMs: 40, teardownTimeoutMs: 120 });
  const r3a = track(pipe3.run([{ id: 1 }]));
  await s3.advance(100);
  assert.equal((await r3a.assertSettled('teardownTimeoutMs override run should settle')).status, 'completed');

  const pipe4 = createPipeline([slowTd], { scheduler: s3, stepTimeoutMs: 40 });
  const r3b = track(pipe4.run([{ id: 1 }], { teardownTimeoutMs: null }));
  await s3.advance(100);
  assert.equal((await r3b.assertSettled('runOptions null teardownTimeoutMs run should settle')).status, 'completed');

  const pipe5 = createPipeline([slowTd], { scheduler: s3, stepTimeoutMs: 40, teardownTimeoutMs: null });
  const r3c = track(pipe5.run([{ id: 1 }]));
  await s3.advance(100);
  assert.equal((await r3c.assertSettled('options null teardownTimeoutMs run should settle')).status, 'completed');
});

test('cancels before start without calling any plugin', TEST_TIMEOUT, async () => {
  const scheduler = createFakeScheduler();
  const called: string[] = [];
  const ac = new AbortController();
  ac.abort(new Error('already done'));

  const result = await settle(
    createPipeline(
    [
      {
        name: 'A',
        setup() {
          called.push('setup');
        },
        process(r) {
          called.push('process');
          return r;
        },
        teardown() {
          called.push('teardown');
        },
      },
    ],
    { scheduler, runTimeoutMs: 50, stepTimeoutMs: 10 },
  ).run([{ id: 0 }, { id: 1 }], { signal: ac.signal }),
    'pre-aborted run should settle',
  );

  assert.deepEqual(called, []);
  assert.equal(scheduler.totalScheduled, 0);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.setupError, null);
  assert.deepEqual(result.teardownErrors, []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(
    result.items.map((item) => ({ index: item.index, status: item.status, record: item.record })),
    [
      { index: 0, status: 'cancelled', record: null },
      { index: 1, status: 'cancelled', record: null },
    ],
  );
});

test('cancels mid-run, stops waiting immediately, and still runs teardown', TEST_TIMEOUT, async () => {
  // Case 1: mid-process with a legacy plugin that never calls done.
  const ac1 = new AbortController();
  let r1Done: ((err: unknown, val?: ImportRecord | null) => void) | undefined;
  let r1Signal: AbortSignal | undefined;
  let tdSignalAborted: boolean | undefined;
  let tdRan = false;
  let settled = false;

  const p1 = createPipeline(
    [
      {
        name: 'hung',
        process(r, ctx, done) {
          if (ctx.recordIndex === 0) {
            done(null, { ...r, ok: true });
            return;
          }
          r1Signal = ctx.signal;
          r1Done = done;
          ctx.signal.addEventListener('abort', () => {
            // Attempting to resolve inside abort listener must not override cancel.
            done(null, { ...r, late: true });
          });
        },
        teardown(ctx, done) {
          tdRan = true;
          tdSignalAborted = ctx.signal.aborted;
          done(null);
        },
      },
    ],
    { concurrency: 1 },
  );

  const run1 = p1.run([{ id: 0 }, { id: 1 }, { id: 2 }], { signal: ac1.signal }).then((res) => {
    settled = true;
    return res;
  });
  await flush();
  assert.equal(settled, false);
  ac1.abort();
  await flush();
  try {
    assert.equal(settled, true, 'cancel must not wait for a hung legacy plugin');
    assert.equal(r1Signal?.aborted, true);
    assert.equal(tdRan, true);
    assert.equal(tdSignalAborted, false, 'teardown signal must start not aborted');
    const res1 = await run1;
    assert.equal(res1.status, 'cancelled');
    assert.deepEqual(
      res1.items.map((item) => item.status),
      ['ok', 'cancelled', 'cancelled'],
    );
  } finally {
    if (!settled && r1Done) r1Done(null, null);
  }

  // Case 2: mid-setup.
  const ac2 = new AbortController();
  const events: string[] = [];
  let bSetupDone: ((err: unknown) => void) | undefined;
  let settled2 = false;
  const run2 = createPipeline([
    { name: 'A', setup: () => { events.push('s:A'); }, process: (r) => r, teardown: () => { events.push('t:A'); } },
    { name: 'B', setup: (_ctx, done) => { events.push('s:B'); bSetupDone = done; }, process: (r) => r, teardown: () => { events.push('t:B'); } },
    { name: 'C', setup: () => { events.push('s:C'); }, process: (r) => r, teardown: () => { events.push('t:C'); } },
  ])
    .run([{ id: 0 }], { signal: ac2.signal })
    .then((res) => {
      settled2 = true;
      return res;
    });
  await flush();
  ac2.abort();
  await flush();
  try {
    assert.equal(settled2, true);
    assert.deepEqual(events, ['s:A', 's:B', 't:A']);
    const res2 = await run2;
    assert.equal(res2.status, 'cancelled');
    assert.equal(res2.setupError, null);
    assert.equal(res2.items[0].status, 'cancelled');
  } finally {
    if (!settled2 && bSetupDone) bSetupDone(null);
  }

  // Case 3: external abort while draining under onError: 'stop'.
  const ac3 = new AbortController();
  const g0 = deferred<ImportRecord>();
  const g1 = deferred<ImportRecord>();
  let settled3 = false;
  const run3 = createPipeline(
    [
      {
        name: 'drain',
        process: (_r, ctx) => (ctx.recordIndex === 0 ? g0.promise : g1.promise),
      },
    ],
    { concurrency: 2, onError: 'stop' },
  )
    .run([{ id: 0 }, { id: 1 }], { signal: ac3.signal })
    .then((res) => {
      settled3 = true;
      return res;
    });
  await flush();
  g0.reject(new Error('fail'));
  await flush();
  assert.equal(settled3, false);
  ac3.abort();
  await flush();
  try {
    assert.equal(settled3, true);
    const res3 = await run3;
    assert.equal(res3.status, 'cancelled');
    assert.equal(res3.items[0].status, 'error');
    assert.equal(res3.items[1].status, 'cancelled');
  } finally {
    if (!settled3) g1.resolve({ id: 1 });
  }
});

test('ignores caller cancellation during teardown and keeps status precedence', TEST_TIMEOUT, async () => {
  // Case 1: abort during teardown does not abort teardown or change 'completed' to 'cancelled'.
  const ac = new AbortController();
  const bTdGate = deferred<void>();
  let bSignal: AbortSignal | undefined;
  let aRan = false;
  const run1 = createPipeline([
    {
      name: 'A',
      process: (r) => r,
      teardown() {
        aRan = true;
      },
    },
    {
      name: 'B',
      process: (r) => r,
      async teardown(ctx) {
        bSignal = ctx.signal;
        await bTdGate.promise;
      },
    },
  ]).run([{ id: 1 }], { signal: ac.signal });

  await flush();
  ac.abort();
  await flush();
  assert.equal(bSignal?.aborted, false);
  bTdGate.resolve();
  const res1 = await settle(run1, 'abort-during-teardown run should settle');
  assert.equal(aRan, true);
  assert.equal(res1.status, 'completed');

  // Case 2: teardown error does not overwrite 'timed_out' or 'cancelled', and abort during teardown after timeout keeps 'timed_out'.
  const s = createFakeScheduler();
  const ac2 = new AbortController();
  const r2 = track(
    createPipeline(
      [
        {
          name: 'A',
          process(_r, _ctx, _done) {},
          teardown() {
            ac2.abort();
            throw new Error('td boom');
          },
        },
      ],
      { scheduler: s, runTimeoutMs: 20 },
    ).run([{ id: 1 }], { signal: ac2.signal }),
  );
  await s.advance(20);
  const res2 = await r2.assertSettled('timed-out run with teardown abort should settle');
  assert.equal(res2.status, 'timed_out');
  assert.equal(res2.teardownErrors.length, 1);

  const ac3 = new AbortController();
  const r3 = track(
    createPipeline([
      {
        name: 'A',
        process(_r, _ctx, _done) {},
        teardown() {
          throw new Error('td boom');
        },
      },
    ]).run([{ id: 1 }], { signal: ac3.signal }),
  );
  await flush();
  ac3.abort();
  await flush();
  const res3 = await r3.assertSettled('cancelled run with teardown error should settle');
  assert.equal(res3.status, 'cancelled');
  assert.equal(res3.teardownErrors.length, 1);
});

test('ignores duplicate callbacks and synchronous throws after callback', TEST_TIMEOUT, async () => {
  const scheduler = createFakeScheduler();
  const downstreamCounts = new Map<number, number>();
  let earlierTdCount = 0;
  let processCount = 0;
  const lateErr = new Error('second-is-error');
  const firstErr = new Error('first-is-error');
  const syncAfterErr = new Error('sync-after-done');

  const earlier: Plugin = {
    name: 'earlier',
    process: (r) => r,
    teardown() {
      earlierTdCount += 1;
    },
  };

  const chatty: Plugin = {
    name: 'chatty',
    setup(_ctx, done) {
      done(null);
      done(null);
    },
    process(record, ctx, done) {
      processCount += 1;
      const mode = record.mode;
      if (mode === 'ok-then-ok') {
        done(null, { ...record, v: 1 });
        done(null, { ...record, v: 2 });
      } else if (mode === 'ok-then-err') {
        done(null, { ...record, v: 1 });
        done(lateErr);
      } else if (mode === 'err-then-ok') {
        done(firstErr);
        done(null, { ...record, v: 2 });
      } else if (mode === 'ok-then-throw') {
        done(null, { ...record, v: 1 });
        throw syncAfterErr;
      } else if (mode === 'throw-then-done') {
        scheduler.setTimeout(() => done(null, { ...record, v: 2 }), 5);
        throw firstErr;
      } else {
        done(null, record);
      }
      void ctx;
    },
    teardown(_ctx, done) {
      done(null);
      done(null);
    },
  };

  const downstream: Plugin = {
    name: 'downstream',
    process(record, ctx) {
      downstreamCounts.set(ctx.recordIndex, (downstreamCounts.get(ctx.recordIndex) ?? 0) + 1);
      return record;
    },
  };

  // Extra slow record keeps the run open until t=10 so throw-then-done's delayed callback arrives mid-run.
  const keeper: Plugin = {
    name: 'keeper',
    process(record, _ctx, done) {
      if (record.mode === 'keep-open') {
        scheduler.setTimeout(() => done(null, record), 10);
      } else {
        done(null, record);
      }
    },
  };

  const runPromise = createPipeline([earlier, chatty, downstream, keeper], {
    scheduler,
    concurrency: 6,
    onError: 'continue',
  }).run([
    { mode: 'ok-then-ok' },
    { mode: 'ok-then-err' },
    { mode: 'err-then-ok' },
    { mode: 'ok-then-throw' },
    { mode: 'throw-then-done' },
    { mode: 'keep-open' },
  ]);
  await scheduler.advance(20);
  const res = await settle(runPromise, 'duplicate callback run should settle');

  assert.equal(processCount, 6);
  assert.equal(earlierTdCount, 1);
  assert.equal(downstreamCounts.get(0), 1);
  assert.equal(downstreamCounts.get(1), 1);
  assert.equal(downstreamCounts.get(3), 1);
  assert.equal(res.items[0].record?.v, 1);
  assert.equal(res.items[1].record?.v, 1);
  assert.equal(res.items[2].status, 'error');
  assert.equal(res.items[2].error?.cause, firstErr);
  assert.equal(res.items[3].record?.v, 1);
  assert.equal(res.items[4].status, 'error');
  assert.equal(res.items[4].error?.cause, firstErr);

  const dupWarnings = res.warnings.filter((w) => w.reason === 'duplicate-callback');
  assert.equal(dupWarnings.length, 7);
  assert.ok(dupWarnings.some((w) => w.stage === 'setup' && w.recordIndex === null));
  assert.ok(dupWarnings.some((w) => w.stage === 'teardown' && w.recordIndex === null));
  assert.ok(dupWarnings.some((w) => w.recordIndex === 1 && w.error === lateErr));
  assert.ok(dupWarnings.some((w) => w.recordIndex === 3 && w.error === syncAfterErr));
  assert.ok(dupWarnings.some((w) => w.recordIndex === 4));
});

test('handles late settlements without unhandled rejections or mutating result', TEST_TIMEOUT, async () => {
  const scheduler = createFakeScheduler();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    const seenWarnings: PipelineWarning[] = [];
    const lateReject = deferred<ImportRecord>();
    const afterResolveReject = deferred<ImportRecord>();
    let lateDone: ((err: unknown, val?: ImportRecord | null) => void) | undefined;
    const midErr = new Error('late-mid-run');
    const postErr = new Error('late-after-run');

    const plugin: Plugin = {
      name: 'flaky',
      process(record, ctx) {
        if (ctx.recordIndex === 0) {
          return lateReject.promise;
        }
        if (ctx.recordIndex === 1) {
          return afterResolveReject.promise;
        }
        return record;
      },
    };
    const cbPlugin: Plugin = {
      name: 'cb-flaky',
      process(record, ctx, done) {
        if (ctx.recordIndex === 2) {
          lateDone = done;
          return;
        }
        done(null, record);
      },
    };

    const runPromise = track(
      createPipeline([plugin, cbPlugin], {
        scheduler,
        concurrency: 3,
        onError: 'continue',
        stepTimeoutMs: 30,
        onWarning: (w) => seenWarnings.push(w),
      }).run([{ id: 0 }, { id: 1 }, { id: 2 }]),
    );

    await scheduler.advance(30);
    const res1 = await runPromise.assertSettled('late-settlement test run1 should settle');
    assert.equal(res1.items[0].status, 'timed_out');
    assert.equal(res1.items[1].status, 'timed_out');
    assert.equal(res1.items[2].status, 'timed_out');

    // Late rejections and callbacks AFTER run() resolved must not mutate res1.warnings or cause unhandledRejection.
    const countBefore = res1.warnings.length;
    afterResolveReject.reject(postErr);
    lateReject.reject(midErr);
    assert.ok(lateDone, 'cb-flaky should have been invoked for record 2');
    lateDone(null, { id: 2, late: true });
    await flush();
    assert.equal(res1.warnings.length, countBefore, 'result.warnings must not be mutated after resolve');
    assert.equal(seenWarnings.length, countBefore + 3);
    assert.ok(seenWarnings.every((w) => w.reason === 'late-settlement'));
    assert.ok(seenWarnings.some((w) => w.error === postErr));

    // Now verify late settlement arriving while run is still active (during teardown) IS in result.warnings.
    const s2 = createFakeScheduler();
    const tdGate = deferred<void>();
    const activeLate = deferred<ImportRecord>();
    const activeErr = new Error('during-teardown');
    const run2 = track(
      createPipeline(
        [
          {
            name: 'slow',
            process: () => activeLate.promise,
            teardown: () => tdGate.promise,
          },
        ],
        { scheduler: s2, stepTimeoutMs: 20, teardownTimeoutMs: null },
      ).run([{ id: 0 }]),
    );

    await s2.advance(20);
    activeLate.reject(activeErr);
    await flush();
    tdGate.resolve();
    await flush();
    const res2 = await run2.assertSettled('late-settlement test run2 should settle');
    assert.equal(res2.warnings.length, 1);
    assert.equal(res2.warnings[0].reason, 'late-settlement');
    assert.equal(res2.warnings[0].error, activeErr);
    assert.equal(res2.warnings[0].recordIndex, 0);

    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('isolates state, run IDs, and failures across concurrent runs', TEST_TIMEOUT, async () => {
  const gate1 = deferred<ImportRecord>();
  const gate2 = deferred<ImportRecord>();
  let sig2: AbortSignal | undefined;
  const seenStates = new Map<string, Set<Record<string, unknown>>>();

  const recordState = (key: string, state: Record<string, unknown>) => {
    const set = seenStates.get(key) ?? new Set();
    set.add(state);
    seenStates.set(key, set);
  };

  const pA: Plugin = {
    name: 'A',
    setup(ctx) {
      ctx.state.owner = `A:${ctx.runId}`;
      recordState(`${ctx.runId}:A`, ctx.state);
    },
    async process(record, ctx) {
      assert.equal(ctx.state.owner, `A:${ctx.runId}`);
      recordState(`${ctx.runId}:A`, ctx.state);
      if (record.which === 1) return gate1.promise;
      sig2 = ctx.signal;
      return gate2.promise;
    },
    teardown(ctx) {
      assert.equal(ctx.state.owner, `A:${ctx.runId}`);
    },
  };
  const pB: Plugin = {
    name: 'B',
    setup(ctx) {
      assert.equal(ctx.state.owner, undefined, 'ctx.state must not be shared across plugins');
      ctx.state.owner = `B:${ctx.runId}`;
      recordState(`${ctx.runId}:B`, ctx.state);
    },
    process(record, ctx) {
      assert.equal(ctx.state.owner, `B:${ctx.runId}`);
      return { ...record, by: ctx.runId };
    },
  };

  const scheduler = createFakeScheduler();
  const pipeline = createPipeline([pA, pB], { scheduler });
  const ac1 = new AbortController();

  const run1 = track(pipeline.run([{ which: 1 }], { signal: ac1.signal, stepTimeoutMs: 50 }));
  const run2 = track(pipeline.run([{ which: 2 }]));
  await flush();

  ac1.abort();
  await scheduler.advance(100);
  assert.equal(sig2?.aborted, false, 'cancelling or timing out run1 must not affect run2');

  gate2.resolve({ which: 2, ok: true });
  await flush();
  gate1.resolve({ which: 1 });
  const res1 = await run1.assertSettled('run1 should settle after abort');
  const res2 = await run2.assertSettled('run2 should settle after gate2 resolves');

  assert.notEqual(res1.runId, res2.runId);
  assert.equal(res1.status, 'cancelled');
  assert.equal(res2.status, 'completed');
  assert.deepEqual(res2.items[0].record, { which: 2, ok: true, by: res2.runId });

  const stateA1 = [...seenStates.get(`${res1.runId}:A`)!][0];
  const stateA2 = [...seenStates.get(`${res2.runId}:A`)!][0];
  const stateB2 = [...seenStates.get(`${res2.runId}:B`)!][0];
  assert.notEqual(stateA1, stateA2);
  assert.notEqual(stateA2, stateB2);
});

test('clears all timers and abort listeners when a run finishes', TEST_TIMEOUT, async () => {
  const scheduler = createFakeScheduler();
  const sharedController = new AbortController();

  const pipeline = createPipeline(
    [
      {
        name: 'worker',
        process(record, _ctx, done) {
          if (record.mode === 'ok') {
            scheduler.setTimeout(() => done(null, record), 5);
          } else if (record.mode === 'err') {
            done(new Error('fail'));
          } else {
            // hangs for timeout/cancel cases
          }
        },
      },
    ],
    { scheduler, stepTimeoutMs: 20, runTimeoutMs: 100, teardownTimeoutMs: 50 },
  );

  // 1. Normal completion.
  const rOk = track(pipeline.run([{ mode: 'ok' }], { signal: sharedController.signal }));
  await scheduler.advance(5);
  await rOk.assertSettled('ok cleanup run should settle');
  assert.equal(scheduler.activeCount, 0, 'timers leaked on ok');
  assert.equal(getEventListeners(sharedController.signal, 'abort').length, 0, 'listener leaked on ok');

  // 2. Error.
  await settle(
    pipeline.run([{ mode: 'err' }], { signal: sharedController.signal }),
    'error cleanup run should settle',
  );
  assert.equal(scheduler.activeCount, 0, 'timers leaked on error');
  assert.equal(getEventListeners(sharedController.signal, 'abort').length, 0, 'listener leaked on error');

  // 3. Step timeout.
  const rStep = track(pipeline.run([{ mode: 'hang' }], { signal: sharedController.signal }));
  await scheduler.advance(20);
  await rStep.assertSettled('step timeout cleanup run should settle');
  assert.equal(scheduler.activeCount, 0, 'timers leaked on step timeout');
  assert.equal(getEventListeners(sharedController.signal, 'abort').length, 0, 'listener leaked on step timeout');

  // 4. Run timeout.
  const rRun = track(
    pipeline.run([{ mode: 'hang' }], {
      signal: sharedController.signal,
      stepTimeoutMs: 200,
      runTimeoutMs: 15,
    }),
  );
  await scheduler.advance(15);
  await rRun.assertSettled('run timeout cleanup run should settle');
  assert.equal(scheduler.activeCount, 0, 'timers leaked on run timeout');
  assert.equal(getEventListeners(sharedController.signal, 'abort').length, 0, 'listener leaked on run timeout');

  // 5. Cancellation.
  const cancelController = new AbortController();
  const rCancel = track(pipeline.run([{ mode: 'hang' }], { signal: cancelController.signal }));
  await flush();
  cancelController.abort();
  await flush();
  await rCancel.assertSettled('cancel cleanup run should settle');
  assert.equal(scheduler.activeCount, 0, 'timers leaked on cancel');
  assert.equal(getEventListeners(cancelController.signal, 'abort').length, 0, 'listener leaked on cancel');
});

test('keeps legacy runImport and importCatalog working with old and new plugins', TEST_TIMEOUT, async () => {
  const mixed = await runImportPromise(
    [
      {
        name: 'cb',
        process(r, _ctx, done) {
          done(null, { ...r, a: 1 });
        },
      },
      {
        name: 'async',
        async process(r) {
          if (r.skip) return null;
          return { ...r, b: 2 };
        },
      },
    ],
    [{ id: 1 }, { id: 2, skip: true }, { id: 3 }],
  );
  assert.deepEqual(mixed, [
    { id: 1, a: 1, b: 2 },
    { id: 3, a: 1, b: 2 },
  ]);

  // Invalid config goes to callback (not thrown synchronously).
  const invalidDeferred = deferred<unknown>();
  let invalidCbCalls = 0;
  assert.doesNotThrow(() => {
    runImport(
      [
        { name: 'dup', process: (r) => r },
        { name: 'dup', process: (r) => r },
      ],
      [],
      (err) => {
        invalidCbCalls += 1;
        invalidDeferred.resolve(err);
      },
    );
  }, 'runImport must pass invalid config to callback instead of throwing synchronously');
  const invalidErr = await settle(
    invalidDeferred.promise,
    'runImport should call callback with INVALID_CONFIG',
  );
  assert.equal(invalidCbCalls, 1, 'runImport callback must be called once on invalid config');
  assert.ok(invalidErr instanceof PipelineError && invalidErr.code === 'INVALID_CONFIG');

  // Error priority: setup > item > teardown.
  const tdErr = new Error('td');
  const itemErr = new Error('item');
  const setupErr = new Error('setup');

  await assert.rejects(
    () =>
      runImportPromise(
        [
          { name: 'a', setup: () => {}, process: (r) => r, teardown: () => { throw tdErr; } },
          { name: 'b', setup: () => { throw setupErr; }, process: (r) => r },
        ],
        [{ id: 1 }],
      ),
    (err: unknown) => err instanceof PipelineError && err.cause === setupErr,
  );

  await assert.rejects(
    () =>
      runImportPromise(
        [
          { name: 'a', process: () => { throw itemErr; }, teardown: () => { throw tdErr; } },
        ],
        [{ id: 1 }],
      ),
    (err: unknown) => err instanceof PipelineError && err.cause === itemErr,
  );

  await assert.rejects(
    () =>
      runImportPromise(
        [{ name: 'a', process: (r) => r, teardown: () => { throw tdErr; } }],
        [{ id: 1 }],
      ),
    (err: unknown) => err instanceof PipelineError && err.cause === tdErr,
  );

  // importCatalog still works and surfaces bad-price failures.
  const summary = await new Promise<CatalogSummary>((resolve, reject) => {
    importCatalog(
      [
        { sku: ' X-1 ', price: '10.00' },
        { sku: '', price: '1.00' },
      ],
      (err, out) => {
        if (err) reject(err);
        else resolve(out!);
      },
    );
  });
  assert.equal(summary.skipped, 1);
  assert.deepEqual(summary.imported, [{ sku: 'X-1', price: '10.00', priceCents: 1000, currency: 'USD' }]);

  await assert.rejects(
    () =>
      new Promise<CatalogSummary>((resolve, reject) => {
        importCatalog([{ sku: 'X-2', price: '-5' }], (err, out) => {
          if (err) reject(err);
          else resolve(out!);
        });
      }),
    (err: unknown) => err instanceof PipelineError && err.code === 'PLUGIN_ERROR',
  );
});

test('retries process steps with backoff, fresh clones, and isolated attempts', TEST_TIMEOUT, async () => {
  const scheduler = createFakeScheduler(0);
  const attemptTimes: number[] = [];
  const attemptNumbers: number[] = [];
  const seenTags: string[][] = [];
  const signals: AbortSignal[] = [];
  let attempt1Done: ((err: unknown, val?: ImportRecord | null) => void) | undefined;
  let setupCalls = 0;
  let teardownCalls = 0;
  let r1Started = false;

  const flaky: Plugin = {
    name: 'flaky',
    retries: 2,
    retryDelayMs: 10,
    setup(_ctx, done) {
      setupCalls += 1;
      done(null);
    },
    process(record, ctx, done) {
      if (ctx.recordIndex === 1) {
        r1Started = true;
        done(null, { ...record, ok: true });
        return;
      }
      attemptTimes.push(scheduler.now());
      attemptNumbers.push(ctx.attempt);
      signals.push(ctx.signal);
      assert.equal(ctx.signal.aborted, false, `attempt ${ctx.attempt} must get a fresh signal`);
      seenTags.push([...(record.tags as string[])]);
      (record.tags as string[]).push(`mut-${ctx.attempt}`);

      if (ctx.attempt === 1) {
        attempt1Done = done;
        // Times out at t=25 (stepTimeoutMs = 25).
        return;
      }
      if (ctx.attempt === 2) {
        // Attempt 2 starts at t=25+10=35; late callback from attempt 1 arrives mid-attempt and must be ignored.
        attempt1Done?.(null, { ...record, stale: true });
        done(new Error('transient'));
        return;
      }
      // Attempt 3 starts at t=35+20=55 (exponential backoff 10 * 2^1 = 20).
      done(null, { ...record, ok: true });
    },
    teardown(_ctx, done) {
      teardownCalls += 1;
      done(null);
    },
  };

  // onError: 'stop' must NOT stop r1 because r0 succeeds on retry; concurrency: 1 must keep r0's slot during backoff.
  const runPromise = track(
    createPipeline([flaky], { scheduler, concurrency: 1, onError: 'stop', stepTimeoutMs: 25 }).run([
      { id: 0, tags: ['orig'] },
      { id: 1, tags: [] },
    ]),
  );

  await scheduler.advance(30);
  // r0 timed out at 25 and is currently in backoff until 35; r1 must NOT have taken the slot.
  assert.equal(r1Started, false, 'record in retry delay must hold its concurrency slot');
  await scheduler.advance(30);
  const res = await runPromise.assertSettled('retry run should finish');

  assert.equal(res.status, 'completed');
  assert.deepEqual(attemptNumbers, [1, 2, 3]);
  assert.deepEqual(attemptTimes, [0, 35, 55]);
  assert.deepEqual(seenTags, [['orig'], ['orig'], ['orig']], 'each attempt must get a fresh clone');
  assert.equal(signals[0].aborted, true);
  assert.notEqual(signals[0], signals[1]);
  assert.notEqual(signals[1], signals[2]);
  assert.deepEqual(res.items[0].record, { id: 0, tags: ['orig', 'mut-3'], ok: true });
  assert.equal(res.items[1].status, 'ok');
  assert.equal(res.warnings.length, 1);
  assert.equal(res.warnings[0].reason, 'late-settlement');
  assert.equal(setupCalls, 1);
  assert.equal(teardownCalls, 1);
  assert.equal(scheduler.activeCount, 0);

  // retryDelayMs: 0 schedules no delay timer, and final attempt error is kept when exhausted.
  const s2 = createFakeScheduler(0);
  const finalErr = new Error('final-boom');
  const r2 = await settle(
    createPipeline(
      [
        {
          name: 'always-fail',
          retries: 1,
          retryDelayMs: 0,
          process(_r, ctx) {
            throw ctx.attempt === 1 ? new Error('first') : finalErr;
          },
        },
      ],
      { scheduler: s2 },
    ).run([{ id: 0 }]),
    'zero-delay retry run should settle',
  );
  assert.equal(s2.totalScheduled, 0, 'retryDelayMs: 0 must not schedule a timer');
  assert.equal(r2.status, 'failed');
  assert.equal(r2.items[0].error?.cause, finalErr);

  // setup and teardown are never retried even when retries > 0.
  let failSetupCalls = 0;
  await settle(
    createPipeline([
      {
        name: 'bad-setup',
        retries: 3,
        setup() {
          failSetupCalls += 1;
          throw new Error('no');
        },
        process: (r) => r,
      },
    ]).run([{ id: 0 }]),
    'bad-setup retry check run should settle',
  );
  assert.equal(failSetupCalls, 1);

  let failTdCalls = 0;
  await settle(
    createPipeline([
      {
        name: 'bad-td',
        retries: 3,
        process: (r) => r,
        teardown() {
          failTdCalls += 1;
          throw new Error('no');
        },
      },
    ]).run([{ id: 0 }]),
    'bad-td retry check run should settle',
  );
  assert.equal(failTdCalls, 1);
});

test('cancels retry backoff on stop, run timeout, and abort', TEST_TIMEOUT, async () => {
  // Case 1: onError: 'stop' cancels r0's retry backoff immediately and prevents r2 from retrying after draining.
  const s1 = createFakeScheduler(0);
  const r1Gate = deferred<ImportRecord>();
  const r2Gate = deferred<ImportRecord>();
  let r0Attempts = 0;
  let r2Attempts = 0;
  let tdRan = false;

  const p1: Plugin = {
    name: 'p1',
    retries: 2,
    retryDelayMs: 100,
    async process(_r, ctx) {
      if (ctx.recordIndex === 0) {
        r0Attempts += 1;
        throw new Error('r0-retryable');
      }
      if (ctx.recordIndex === 1) return r1Gate.promise;
      r2Attempts += 1;
      return r2Gate.promise;
    },
    teardown() {
      tdRan = true;
    },
  };
  const p2: Plugin = {
    name: 'p2',
    process(r, ctx) {
      if (ctx.recordIndex === 1) throw new Error('r1-fatal-no-retry');
      return r;
    },
  };

  const run1 = track(
    createPipeline([p1, p2], { scheduler: s1, concurrency: 3, onError: 'stop' }).run([
      { id: 0 },
      { id: 1 },
      { id: 2 },
    ]),
  );
  await flush();
  assert.equal(r0Attempts, 1);
  assert.equal(s1.activeCount, 1, 'r0 should be waiting on its retry timer');

  // r1 fails fatally in p2 (no retries), triggering stop.
  r1Gate.resolve({ id: 1 });
  await flush();
  assert.equal(s1.activeCount, 0, 'r0 backoff timer must be cleared immediately on stop');
  assert.equal(tdRan, false, 'must still drain r2 attempt 1');

  // r2 attempt 1 fails while draining: must NOT retry.
  r2Gate.reject(new Error('r2-failed-during-drain'));
  await flush();
  const res1 = await run1.assertSettled('stop must not wait for cancelled backoff timer');
  assert.equal(tdRan, true);
  assert.equal(r0Attempts, 1);
  assert.equal(r2Attempts, 1);
  assert.deepEqual(
    res1.items.map((item) => item.status),
    ['cancelled', 'error', 'error'],
  );

  // Case 2: runTimeoutMs fires at exact same timestamp as retryDelayMs -> runTimeoutMs wins, no attempt 2.
  const s2 = createFakeScheduler(0, { reverseTies: true });
  let tieAttempts = 0;
  const run2 = track(
    createPipeline(
      [
        {
          name: 'retry-tie',
          retries: 2,
          retryDelayMs: 50,
          process() {
            tieAttempts += 1;
            throw new Error('retry');
          },
        },
      ],
      { scheduler: s2, runTimeoutMs: 50 },
    ).run([{ id: 0 }]),
  );
  await s2.advance(50);
  const res2 = await run2.assertSettled('backoff tie run should settle');
  assert.equal(tieAttempts, 1, 'attempt 2 must not start on tie with runTimeoutMs');
  assert.equal(res2.status, 'timed_out');
  assert.equal(res2.items[0].status, 'timed_out');
  assert.equal(res2.items[0].error?.code, 'RUN_TIMEOUT');
  assert.equal(res2.items[0].plugin, 'retry-tie');
  assert.equal(s2.activeCount, 0);

  // Case 3: external abort during backoff clears timer immediately.
  const s3 = createFakeScheduler(0);
  const ac = new AbortController();
  let abortAttempts = 0;
  const run3 = track(
    createPipeline(
      [
        {
          name: 'retry-abort',
          retries: 2,
          retryDelayMs: 200,
          process() {
            abortAttempts += 1;
            throw new Error('retry');
          },
        },
      ],
      { scheduler: s3 },
    ).run([{ id: 0 }], { signal: ac.signal }),
  );
  await flush();
  assert.equal(s3.activeCount, 1);
  ac.abort();
  await flush();
  const res3 = await run3.assertSettled('abort during backoff should settle immediately');
  assert.equal(abortAttempts, 1);
  assert.equal(res3.status, 'cancelled');
  assert.equal(res3.items[0].status, 'cancelled');
  assert.equal(s3.activeCount, 0);
});

test('enforces per-plugin concurrency without starving or leaking slots', TEST_TIMEOUT, async () => {
  // Config validation for new options.
  const expectInvalid = (fn: () => unknown, label: string) =>
    assert.throws(fn, (e: unknown) => e instanceof PipelineError && e.code === 'INVALID_CONFIG', label);
  expectInvalid(() => createPipeline([{ name: 'a', concurrency: 0, process: (r) => r }]), 'plugin concurrency 0');
  expectInvalid(() => createPipeline([{ name: 'a', concurrency: 1.5, process: (r) => r }]), 'plugin concurrency 1.5');
  expectInvalid(() => createPipeline([{ name: 'a', retries: -1, process: (r) => r }]), 'retries -1');
  expectInvalid(() => createPipeline([{ name: 'a', retries: 0.5, process: (r) => r }]), 'retries 0.5');
  expectInvalid(() => createPipeline([{ name: 'a', retryDelayMs: -1, process: (r) => r }]), 'retryDelayMs -1');
  expectInvalid(() => createPipeline([], { keyField: '' }), 'empty keyField');
  expectInvalid(() => createPipeline([], { keyField: '   ' }), 'blank keyField');
  await assert.rejects(
    () =>
      settle(
        createPipeline([]).run([], { onItem: 'bad' as unknown as () => void }),
        'invalid onItem should reject',
      ),
    (e: unknown) => e instanceof PipelineError && e.code === 'INVALID_CONFIG',
  );

  // Case 1: stepTimeoutMs starts only on acquire (not while queued), FIFO order, late callback does not double-release,
  // and retry releases slot and re-acquires at the back of the FIFO queue.
  const scheduler = createFakeScheduler(0);
  let activeInLimited = 0;
  let maxInLimited = 0;
  const enterOrder: string[] = [];
  const p0Started: number[] = [];
  let r0LateDone: ((err: unknown, val?: ImportRecord | null) => void) | undefined;

  const fast: Plugin = {
    name: 'fast',
    process(r, ctx) {
      p0Started.push(ctx.recordIndex);
      return r;
    },
  };
  const limited: Plugin = {
    name: 'limited',
    concurrency: 1,
    retries: 1,
    retryDelayMs: 0,
    process(r, ctx, done) {
      activeInLimited += 1;
      maxInLimited = Math.max(maxInLimited, activeInLimited);
      enterOrder.push(`${ctx.recordIndex}#${ctx.attempt}`);
      const finish = (err: unknown, val?: ImportRecord | null) => {
        activeInLimited -= 1;
        done(err, val);
      };
      if (ctx.recordIndex === 0 && ctx.attempt === 1) {
        // Times out at t=30; slot releases immediately without calling done.
        r0LateDone = done;
        ctx.signal.addEventListener(
          'abort',
          () => {
            activeInLimited -= 1;
          },
          { once: true },
        );
        return;
      }
      if (ctx.recordIndex === 1) {
        // Waited 30ms queued (must NOT time out!). Acquires at t=30, takes 20ms -> t=50.
        // While r1 is active, fire r0's late callback to ensure no double-release allows r2 in early.
        scheduler.setTimeout(() => {
          r0LateDone?.(null, { ...r, stale: true });
        }, 5);
        scheduler.setTimeout(() => finish(null, { ...r, ok: true }), 20);
        return;
      }
      // r2 (at t=50..70) and r0#2 (at t=70..90).
      scheduler.setTimeout(() => finish(null, { ...r, ok: true }), 20);
    },
  };

  const run1 = track(
    createPipeline([fast, limited], {
      scheduler,
      concurrency: 3,
      stepTimeoutMs: 30,
      onError: 'continue',
    }).run([{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }]),
  );

  await scheduler.advance(10);
  // r3 must NOT start in fast because r0, r1, r2 hold pipeline concurrency 3 (even while r1/r2 wait in limited).
  assert.deepEqual(p0Started, [0, 1, 2]);
  await scheduler.advance(150);
  const res1 = await run1.assertSettled('per-plugin concurrency run should finish');

  assert.equal(res1.status, 'completed');
  assert.equal(maxInLimited, 1, 'plugin concurrency cap must never be exceeded');
  assert.deepEqual(enterOrder, ['0#1', '1#1', '2#1', '0#2', '3#1']);
  assert.equal(scheduler.activeCount, 0);

  // Case 2: onError: 'stop' evicts queued waiters immediately (before active holder finishes) without calling the plugin.
  const route0Gate = deferred<ImportRecord>();
  const g1 = deferred<ImportRecord>();
  const g2 = deferred<ImportRecord>();
  const limitedSeen: number[] = [];
  const emitted: Array<{ index: number; status: string }> = [];
  const run2 = track(
    createPipeline(
      [
        {
          name: 'route',
          process: (r, ctx) => {
            if (ctx.recordIndex === 0) return route0Gate.promise;
            if (ctx.recordIndex === 2) return g2.promise;
            return r;
          },
        },
        {
          name: 'cap',
          concurrency: 1,
          process(_r, ctx) {
            limitedSeen.push(ctx.recordIndex);
            return g1.promise;
          },
        },
      ],
      { concurrency: 3, onError: 'stop' },
    ).run([{ id: 0 }, { id: 1 }, { id: 2 }], {
      onItem: (item) => emitted.push({ index: item.index, status: item.status }),
    }),
  );
  await flush();
  assert.deepEqual(limitedSeen, [1]); // r1 holds cap's single slot.
  route0Gate.resolve({ id: 0 });
  await flush();
  assert.deepEqual(limitedSeen, [1]); // r0 is queued waiting for cap's slot.
  g2.reject(new Error('boom'));
  await flush();
  assert.deepEqual(emitted, [{ index: 0, status: 'cancelled' }], 'queued r0 must be cancelled immediately');
  g1.resolve({ id: 1, ok: true });
  await flush();
  const res2 = await run2.assertSettled('stop with queued waiter should settle');
  assert.deepEqual(limitedSeen, [1], 'queued waiter r0 must be evicted and never enter cap');
  assert.deepEqual(
    res2.items.map((item) => item.status),
    ['cancelled', 'ok', 'error'],
  );

  // Case 3: plugin.concurrency is isolated per run (not shared across concurrent runs).
  const aGate = deferred<ImportRecord>();
  const bGate = deferred<ImportRecord>();
  let concurrentRunsActive = 0;
  const pipe3 = createPipeline([
    {
      name: 'iso',
      concurrency: 1,
      process(r) {
        concurrentRunsActive += 1;
        return r.run === 'a' ? aGate.promise : bGate.promise;
      },
    },
  ]);
  const ra = track(pipe3.run([{ run: 'a' }]));
  const rb = track(pipe3.run([{ run: 'b' }]));
  await flush();
  assert.equal(concurrentRunsActive, 2, 'each run gets its own plugin concurrency limit');
  aGate.resolve({ run: 'a' });
  bGate.resolve({ run: 'b' });
  await flush();
  assert.equal((await ra.assertSettled('ra')).status, 'completed');
  assert.equal((await rb.assertSettled('rb')).status, 'completed');
});

test('serializes matching keys and emits onItem in order without nesting', TEST_TIMEOUT, async () => {
  // Case 1: keyField skips blocked keys, keeps same-key order across retries/failures/skips, ignores empty/null/non-string,
  // compares untrimmed initial input value even if a plugin mutates record[keyField].
  const scheduler = createFakeScheduler(0);
  const gates = Array.from({ length: 7 }, () => deferred<ImportRecord | null>());
  const started: number[] = [];

  const pipe = createPipeline(
    [
      {
        name: 'work',
        retries: 1,
        retryDelayMs: 10,
        async process(record, ctx) {
          if (ctx.attempt === 1) started.push(ctx.recordIndex);
          // Mutate sku; must not affect key tracking.
          const mutated = { ...record, sku: 'MUTATED' };
          if (ctx.recordIndex === 0 && ctx.attempt === 1) {
            throw new Error('retry-r0');
          }
          const res = await gates[ctx.recordIndex].promise;
          return res === null ? null : { ...mutated, ...res };
        },
      },
    ],
    { scheduler, concurrency: 2, keyField: 'sku', onError: 'continue' },
  );

  const run1 = track(
    pipe.run([
      { sku: 'A' },     // 0
      { sku: 'A' },     // 1 (blocked by 0)
      { sku: 'B' },     // 2 (skips ahead of 1)
      { sku: '' },      // 3 (no key)
      { sku: ' A ' },   // 4 (distinct from 'A', untrimmed)
      { sku: 'A' },     // 5 (blocked behind 1)
      { sku: null },    // 6 (no key)
    ]),
  );

  await scheduler.advance(5);
  // 0 is in retry backoff (must still hold 'A'); 2 skipped ahead of 1.
  assert.deepEqual(started, [0, 2]);
  await scheduler.advance(5); // t=10: 0 starts attempt 2.
  assert.deepEqual(started, [0, 2]);

  // Finish 2 -> 3 ('') starts because 1 is still blocked by 0.
  gates[2].resolve({ v: 2 });
  await flush();
  assert.deepEqual(started, [0, 2, 3]);

  // Finish 3 -> 4 (' A ') starts concurrently with 0 ('A').
  gates[3].resolve({ v: 3 });
  await flush();
  assert.deepEqual(started, [0, 2, 3, 4]);

  // 0 fails on attempt 2 -> releases 'A', so 1 starts (before 5!).
  gates[0].reject(new Error('r0-dead'));
  await flush();
  assert.deepEqual(started, [0, 2, 3, 4, 1]);

  // 1 is skipped -> releases 'A', so 5 starts.
  gates[1].resolve(null);
  await flush();
  assert.deepEqual(started, [0, 2, 3, 4, 1, 5]);

  gates[4].resolve({ v: 4 });
  await flush();
  assert.deepEqual(started, [0, 2, 3, 4, 1, 5, 6]);

  gates[5].resolve({ v: 5 });
  gates[6].resolve({ v: 6 });
  await flush();
  const res1 = await run1.assertSettled('keyField run should finish');
  assert.deepEqual(
    res1.items.map((item) => item.status),
    ['error', 'skipped', 'ok', 'ok', 'ok', 'ok', 'ok'],
  );

  // keyField: null in runOptions disables serialization.
  const noKeyStarted: number[] = [];
  const noKeyGate = deferred<ImportRecord>();
  const runNoKey = track(
    createPipeline(
      [
        {
          name: 'p',
          process(_r, ctx) {
            noKeyStarted.push(ctx.recordIndex);
            return noKeyGate.promise;
          },
        },
      ],
      { concurrency: 2, keyField: 'sku' },
    ).run([{ sku: 'A' }, { sku: 'A' }], { keyField: null }),
  );
  await flush();
  assert.deepEqual(noKeyStarted, [0, 1]);
  noKeyGate.resolve({ ok: true });
  await flush();
  assert.equal((await runNoKey.assertSettled('keyField null run')).status, 'completed');

  // Inherited keyField properties must not serialize with own-property keys.
  const inheritedRecord = Object.create({ sku: 'A' }) as ImportRecord;
  inheritedRecord.id = 1;
  const inheritedStarted: number[] = [];
  const inheritedGate = deferred<ImportRecord>();
  const runInherited = track(
    createPipeline(
      [
        {
          name: 'p',
          process(_r, ctx) {
            inheritedStarted.push(ctx.recordIndex);
            return inheritedGate.promise;
          },
        },
      ],
      { concurrency: 2, keyField: 'sku' },
    ).run([{ sku: 'A', id: 0 }, inheritedRecord]),
  );
  await flush();
  assert.deepEqual(
    inheritedStarted,
    [0, 1],
    'inherited keyField property must not serialize with own-property key',
  );
  inheritedGate.resolve({ ok: true });
  await flush();
  assert.equal((await runInherited.assertSettled('inherited keyField run')).status, 'completed');

  // Case 2: onItem delivers contiguous prefixes in ascending order, clones record, is never nested when
  // onItem synchronously calls ac.abort(), and finishes all deliveries before teardown.
  const ac = new AbortController();
  const g0 = deferred<ImportRecord>();
  const g1 = deferred<ImportRecord>();
  const g2 = deferred<ImportRecord>();
  const events: string[] = [];
  const deliveredStatuses: Array<{ index: number; status: string }> = [];

  const run2 = track(
    createPipeline(
      [
        {
          name: 'p',
          process(_r, ctx) {
            if (ctx.recordIndex === 0) return g0.promise;
            if (ctx.recordIndex === 1) return g1.promise;
            return g2.promise;
          },
          teardown() {
            events.push('teardown');
          },
        },
      ],
      { concurrency: 3 },
    ).run([{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }], {
      signal: ac.signal,
      onItem(item) {
        events.push(`enter:${item.index}`);
        deliveredStatuses.push({ index: item.index, status: item.status });
        if (item.record) {
          item.record.tampered = true;
          (item.record.tags as string[]).push('tampered');
        }
        if (item.index === 0) {
          ac.abort();
        }
        events.push(`exit:${item.index}`);
      },
    }),
  );

  await flush();
  // Finish 1 before 0: onItem must wait for 0.
  g1.resolve({ id: 1, tags: ['ok'] });
  await flush();
  assert.deepEqual(events, []);

  // Finish 0: triggers non-nested delivery 0 (aborts), 1 (already ok), 2 (cancelled), 3 (cancelled), then teardown.
  g0.resolve({ id: 0, tags: ['ok'] });
  await flush();
  const res2 = await run2.assertSettled('onItem re-entrant abort run should settle');
  assert.equal(res2.status, 'cancelled');
  assert.deepEqual(events, [
    'enter:0',
    'exit:0',
    'enter:1',
    'exit:1',
    'enter:2',
    'exit:2',
    'enter:3',
    'exit:3',
    'teardown',
  ]);
  assert.deepEqual(deliveredStatuses, [
    { index: 0, status: 'ok' },
    { index: 1, status: 'ok' },
    { index: 2, status: 'cancelled' },
    { index: 3, status: 'cancelled' },
  ]);
  assert.equal(res2.items[0].record?.tampered, undefined, 'mutating onItem record must not mutate result');
  assert.deepEqual(
    res2.items[0].record?.tags,
    ['ok'],
    'mutating nested fields in onItem record must not mutate result',
  );
  assert.deepEqual(
    res2.items[1].record?.tags,
    ['ok'],
    'mutating nested fields in onItem record must not mutate result',
  );
  g2.resolve({ id: 2 });

  // Already-aborted signal must not call onItem.
  const preAborted = new AbortController();
  preAborted.abort();
  let calledOnPreAbort = false;
  await settle(
    createPipeline([]).run([{ id: 0 }], {
      signal: preAborted.signal,
      onItem() {
        calledOnPreAbort = true;
      },
    }),
    'pre-aborted onItem run should settle',
  );
  assert.equal(calledOnPreAbort, false);
});
