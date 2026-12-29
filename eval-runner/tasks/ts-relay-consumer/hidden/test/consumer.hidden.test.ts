import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import {
  MAX_ACK_BATCH,
  MAX_BATCH_BYTES,
  MAX_DEAD_LETTER_REASON_BYTES,
  MAX_EXTEND_BATCH,
  MAX_NACK_BATCH,
  MAX_PULL,
  RateLimitedError,
  RelayAuthError,
  RelayClient,
  RelayUnavailableError,
  nackBatchBytes,
  receiptBatchBytes,
} from '../sdk/relaykit/index.ts';
import type {
  Delivery,
  ExtendItemResult,
  NackItem,
  Transport,
  TransportRequest,
  TransportResponse,
} from '../sdk/relaykit/index.ts';
import { consumeMessages, MemoryInbox, PermanentError } from '../src/index.ts';
import type { Clock, MessageEvent, Summary } from '../src/index.ts';

class VirtualClock implements Clock {
  #now: number;
  #seq = 0;
  #timers = new Map<number, { due: number; seq: number; fn: () => void }>();
  #scheduled = false;
  #stopped = false;
  #steps = 0;
  readonly #maxSteps: number;
  #onError: ((err: Error) => void) | null = null;
  readonly delays: number[] = [];

  constructor(startMs = 0, maxSteps = 20_000) {
    this.#now = startMs;
    this.#maxSteps = maxSteps;
  }

  now(): number {
    return this.#now;
  }

  setTimeout(callback: () => void, ms: number): number {
    const id = ++this.#seq;
    const delay = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    this.delays.push(delay);
    this.#timers.set(id, { due: this.#now + delay, seq: id, fn: callback });
    this.#kick();
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') this.#timers.delete(handle);
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const id = ++this.#seq;
      const delay = Number.isFinite(ms) ? Math.max(0, ms) : 0;
      this.#timers.set(id, { due: this.#now + delay, seq: id, fn: resolve });
      this.#kick();
    });
  }

  pending(): number {
    return this.#timers.size;
  }

  stop(): void {
    this.#stopped = true;
    this.#timers.clear();
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    let rejectGuard!: (err: Error) => void;
    const guard = new Promise<never>((_resolve, reject) => {
      rejectGuard = reject;
    });
    this.#onError = rejectGuard;
    try {
      return await Promise.race([fn(), guard]);
    } finally {
      this.#onError = null;
      this.stop();
    }
  }

  #kick(): void {
    if (this.#scheduled || this.#stopped || this.#timers.size === 0) return;
    this.#scheduled = true;
    setImmediate(() => {
      this.#scheduled = false;
      if (this.#stopped || this.#timers.size === 0) return;
      if (++this.#steps > this.#maxSteps) {
        const err = new Error(`VirtualClock exceeded ${this.#maxSteps} steps`);
        this.stop();
        this.#onError?.(err);
        return;
      }
      let nextId = -1;
      let next: { due: number; seq: number; fn: () => void } | undefined;
      for (const [id, entry] of this.#timers) {
        if (!next || entry.due < next.due || (entry.due === next.due && entry.seq < next.seq)) {
          next = entry;
          nextId = id;
        }
      }
      if (!next) return;
      this.#timers.delete(nextId);
      if (next.due > this.#now) this.#now = next.due;
      try {
        next.fn();
      } catch (err) {
        this.stop();
        this.#onError?.(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      this.#kick();
    });
  }
}

interface ActiveLease {
  delivery: Delivery;
  receipt: string;
  version: number;
  leaseUntilMs: number;
  maxLeaseUntilMs: number;
  state: 'leased' | 'acked' | 'nacked' | 'dead_lettered';
}

interface PullSpec {
  messages: Delivery[];
  hasMore: boolean;
}

function encodeJson(value: unknown): Uint8Array {
  return Buffer.from(JSON.stringify(value), 'utf8');
}

function makeDelivery(
  id: string,
  overrides: Partial<Delivery> & { json?: unknown } = {},
): Delivery {
  const { json, ...rest } = overrides;
  return {
    id,
    receipt: rest.receipt ?? `r-${id}-1`,
    orderingKey: rest.orderingKey ?? null,
    attempt: rest.attempt ?? 1,
    payload: rest.payload ?? encodeJson(json !== undefined ? json : { id }),
    attributes: rest.attributes ?? {},
    leaseUntilMs: rest.leaseUntilMs ?? 10_000,
    maxLeaseUntilMs: rest.maxLeaseUntilMs ?? 30_000,
  };
}

class FakeBroker {
  readonly clock: VirtualClock;
  readonly pulls: PullSpec[];
  readonly log: Array<{ op: TransportRequest['op']; at: number; req: TransportRequest }> = [];
  readonly leases = new Map<string, ActiveLease>();
  readonly byId = new Map<string, ActiveLease[]>();
  readonly acked: string[] = [];
  readonly nacked: Array<{ id: string; receipt: string; delaySeconds: number; at: number }> = [];
  readonly deadLettered: Array<{ id: string; receipt: string; reason: string; at: number }> = [];
  readonly pullRequests: number[] = [];
  readonly ackBatchSizes: number[] = [];
  readonly nackBatchSizes: number[] = [];
  readonly extendBatchSizes: number[] = [];
  readonly extendSeconds: number[] = [];
  #receiptSeq = 0;

  hook?: (req: TransportRequest, now: number) => Promise<TransportResponse | void> | TransportResponse | void;
  forceExpireReceipt = new Set<string>();
  forceNotFoundReceipt = new Set<string>();
  forceCappedReceipt = new Set<string>();
  reverseReplies = true;
  makeNextReceipt?: (delivery: Delivery, version: number, seq: number) => string;

  constructor(clock: VirtualClock, pulls: PullSpec[]) {
    this.clock = clock;
    this.pulls = [...pulls];
  }

  #order<T>(items: T[]): T[] {
    return this.reverseReplies ? [...items].reverse() : items;
  }

  #register(delivery: Delivery): Delivery {
    const lease: ActiveLease = {
      delivery,
      receipt: delivery.receipt,
      version: 1,
      leaseUntilMs: delivery.leaseUntilMs,
      maxLeaseUntilMs: delivery.maxLeaseUntilMs,
      state: 'leased',
    };
    this.leases.set(delivery.receipt, lease);
    const list = this.byId.get(delivery.id) ?? [];
    list.push(lease);
    this.byId.set(delivery.id, list);
    return delivery;
  }

  transport: Transport = async (req: TransportRequest): Promise<TransportResponse> => {
    const now = this.clock.now();
    this.log.push({ op: req.op, at: now, req });
    if (this.hook) {
      const override = await this.hook(req, now);
      if (override) return override;
    }

    if (req.op === 'pull') {
      this.pullRequests.push(req.maxMessages);
      assert.ok(req.maxMessages >= 1 && req.maxMessages <= MAX_PULL);
      const spec = this.pulls.shift();
      if (!spec) {
        return { status: 200, body: { messages: [], hasMore: false } };
      }
      const messages = spec.messages.slice(0, req.maxMessages).map((d) => this.#register(d));
      const leftover = spec.messages.slice(req.maxMessages);
      if (leftover.length > 0) {
        this.pulls.unshift({ messages: leftover, hasMore: spec.hasMore });
        return { status: 200, body: { messages, hasMore: true } };
      }
      return { status: 200, body: { messages, hasMore: spec.hasMore } };
    }

    if (req.op === 'ack') {
      this.ackBatchSizes.push(req.receipts.length);
      assert.ok(req.receipts.length >= 1 && req.receipts.length <= MAX_ACK_BATCH);
      assert.ok(receiptBatchBytes(req.receipts) <= MAX_BATCH_BYTES);
      const items = req.receipts.map((receipt) => {
        if (this.forceNotFoundReceipt.has(receipt)) return { receipt, status: 'not_found' as const };
        if (this.forceExpireReceipt.has(receipt)) return { receipt, status: 'expired' as const };
        const lease = this.leases.get(receipt);
        if (!lease) return { receipt, status: 'not_found' as const };
        if (lease.state === 'acked') return { receipt, status: 'acked' as const };
        if (lease.state !== 'leased') return { receipt, status: 'not_found' as const };
        if (now >= lease.leaseUntilMs) return { receipt, status: 'expired' as const };
        lease.state = 'acked';
        this.acked.push(lease.delivery.id);
        return { receipt, status: 'acked' as const };
      });
      return { status: 200, body: { items: this.#order(items) } };
    }

    if (req.op === 'nack') {
      this.nackBatchSizes.push(req.items.length);
      assert.ok(req.items.length >= 1 && req.items.length <= MAX_NACK_BATCH);
      assert.ok(nackBatchBytes(req.items) <= MAX_BATCH_BYTES);
      const items = req.items.map(({ receipt, delaySeconds }: NackItem) => {
        if (this.forceNotFoundReceipt.has(receipt)) return { receipt, status: 'not_found' as const };
        if (this.forceExpireReceipt.has(receipt)) return { receipt, status: 'expired' as const };
        const lease = this.leases.get(receipt);
        if (!lease) return { receipt, status: 'not_found' as const };
        if (lease.state === 'nacked') return { receipt, status: 'nacked' as const };
        if (lease.state !== 'leased') return { receipt, status: 'not_found' as const };
        if (now >= lease.leaseUntilMs) return { receipt, status: 'expired' as const };
        lease.state = 'nacked';
        this.nacked.push({ id: lease.delivery.id, receipt, delaySeconds, at: now });
        return { receipt, status: 'nacked' as const };
      });
      return { status: 200, body: { items: this.#order(items) } };
    }

    if (req.op === 'extend') {
      this.extendBatchSizes.push(req.receipts.length);
      this.extendSeconds.push(req.extendBySeconds);
      assert.ok(req.receipts.length >= 1 && req.receipts.length <= MAX_EXTEND_BATCH);
      assert.ok(receiptBatchBytes(req.receipts) <= MAX_BATCH_BYTES);
      const items: ExtendItemResult[] = req.receipts.map((receipt) => {
        if (this.forceNotFoundReceipt.has(receipt)) return { receipt, status: 'not_found' };
        if (this.forceExpireReceipt.has(receipt)) return { receipt, status: 'expired' };
        const lease = this.leases.get(receipt);
        if (!lease || lease.state !== 'leased') return { receipt, status: 'not_found' };
        if (now >= lease.leaseUntilMs) return { receipt, status: 'expired' };
        if (this.forceCappedReceipt.has(receipt) || lease.leaseUntilMs >= lease.maxLeaseUntilMs) {
          return { receipt, status: 'capped', leaseUntilMs: lease.leaseUntilMs };
        }
        const nextDeadline = Math.min(
          lease.maxLeaseUntilMs,
          Math.max(lease.leaseUntilMs, now + req.extendBySeconds * 1000),
        );
        if (nextDeadline <= lease.leaseUntilMs) {
          return { receipt, status: 'capped', leaseUntilMs: lease.leaseUntilMs };
        }
        lease.version += 1;
        const seq = ++this.#receiptSeq;
        const nextReceipt = this.makeNextReceipt
          ? this.makeNextReceipt(lease.delivery, lease.version, seq)
          : `${lease.delivery.id}-v${lease.version}-${seq}`;
        this.leases.delete(receipt);
        lease.receipt = nextReceipt;
        lease.leaseUntilMs = nextDeadline;
        this.leases.set(nextReceipt, lease);
        return { receipt, status: 'extended', nextReceipt, leaseUntilMs: nextDeadline };
      });
      return { status: 200, body: { items: this.#order(items) } };
    }

    if (req.op === 'deadLetter') {
      const { receipt, reason } = req;
      if (this.forceNotFoundReceipt.has(receipt)) {
        return { status: 200, body: { receipt, status: 'not_found' } };
      }
      if (this.forceExpireReceipt.has(receipt)) {
        return { status: 200, body: { receipt, status: 'expired' } };
      }
      const lease = this.leases.get(receipt);
      if (!lease) return { status: 200, body: { receipt, status: 'not_found' } };
      if (lease.state === 'dead_lettered') return { status: 200, body: { receipt, status: 'moved' } };
      if (lease.state !== 'leased') return { status: 200, body: { receipt, status: 'not_found' } };
      if (now >= lease.leaseUntilMs) return { status: 200, body: { receipt, status: 'expired' } };
      lease.state = 'dead_lettered';
      this.deadLettered.push({ id: lease.delivery.id, receipt, reason, at: now });
      return { status: 200, body: { receipt, status: 'moved' } };
    }

    return { status: 500, message: 'unknown op' };
  };
}

const ZERO: Summary = {
  processed: 0,
  duplicates: 0,
  retried: 0,
  deferred: 0,
  deadLettered: 0,
  expired: 0,
};

function sumSummary(s: Summary): number {
  return s.processed + s.duplicates + s.retried + s.deferred + s.deadLettered + s.expired;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('sdk and fixed source files are unchanged', () => {
  const files = [
    'sdk/relaykit/README.md',
    'sdk/relaykit/client.ts',
    'sdk/relaykit/errors.ts',
    'sdk/relaykit/index.ts',
    'sdk/relaykit/types.ts',
    'src/errors.ts',
    'src/inbox.ts',
    'src/index.ts',
    'src/types.ts',
  ];
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    hash.update(`${file}\0`).update(fs.readFileSync(file));
  }
  assert.equal(
    hash.digest('hex'),
    '7c1984d1ee223a0c9a3d6d026111537245d85279470e7402aca859307228bced',
  );
});

test('empty subscription makes one pull and maxMessages zero makes none', async () => {
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [{ messages: [], hasMore: false }]);
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        handler: () => {},
      }),
    );
    assert.deepEqual(summary, ZERO);
    assert.equal(broker.pullRequests.length, 1);
    assert.equal(broker.log.length, 1);
  }
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [{ messages: [makeDelivery('m1')], hasMore: true }]);
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        maxMessages: 0,
        handler: () => {
          throw new Error('should not run');
        },
      }),
    );
    assert.deepEqual(summary, ZERO);
    assert.equal(broker.log.length, 0);
  }
});

test('drains short and empty pulls until hasMore is false', async () => {
  const clock = new VirtualClock();
  const broker = new FakeBroker(clock, [
    { messages: [makeDelivery('m1')], hasMore: true },
    { messages: [], hasMore: true },
    { messages: [makeDelivery('m2'), makeDelivery('m3')], hasMore: true },
    { messages: [], hasMore: false },
  ]);
  const seen: string[] = [];
  const summary = await clock.run(() =>
    consumeMessages({
      client: new RelayClient(broker.transport),
      subscription: 'orders',
      inbox: new MemoryInbox(),
      clock,
      handler: (e) => {
        seen.push(e.id);
      },
    }),
  );
  assert.deepEqual(seen, ['m1', 'm2', 'm3']);
  assert.deepEqual(summary, { ...ZERO, processed: 3 });
  assert.equal(broker.pullRequests.length, 4);
});

test('respects MAX_PULL and maxMessages budget', async () => {
  const clock = new VirtualClock();
  const broker = new FakeBroker(clock, [
    {
      messages: [
        makeDelivery('dup'),
        makeDelivery('m2'),
        makeDelivery('m3'),
        makeDelivery('m4'),
        makeDelivery('m5'),
      ],
      hasMore: true,
    },
    {
      messages: [
        makeDelivery('m6'),
        makeDelivery('m7'),
        makeDelivery('m8'),
        makeDelivery('m9'),
        makeDelivery('m10'),
        makeDelivery('m11'),
        makeDelivery('m12'),
      ],
      hasMore: true,
    },
  ]);
  const inbox = new MemoryInbox(['dup']);
  const summary = await clock.run(() =>
    consumeMessages({
      client: new RelayClient(broker.transport),
      subscription: 'orders',
      inbox,
      clock,
      maxMessages: 11,
      handler: () => {},
    }),
  );
  assert.deepEqual(broker.pullRequests, [8, 6]);
  assert.deepEqual(summary, { ...ZERO, processed: 10, duplicates: 1 });
  assert.equal(inbox.has('m12'), false);
});

test('batches acknowledgements up to the SDK limit and matches by receipt', async () => {
  const clock = new VirtualClock();
  const batch1 = Array.from({ length: 8 }, (_, i) => makeDelivery(`a${i + 1}`));
  const batch2 = Array.from({ length: 4 }, (_, i) => makeDelivery(`b${i + 1}`));
  const broker = new FakeBroker(clock, [
    { messages: batch1, hasMore: true },
    { messages: batch2, hasMore: false },
  ]);
  // a5 is already in inbox (duplicate). Force only a1 to expire on ack; because replies are
  // reversed, matching by position mistakes a1 for acked and a5 for expired (losing expired=1).
  broker.forceExpireReceipt.add('r-a1-1');
  const summary = await clock.run(() =>
    consumeMessages({
      client: new RelayClient(broker.transport),
      subscription: 'orders',
      inbox: new MemoryInbox(['a5']),
      clock,
      handler: () => {},
    }),
  );
  assert.deepEqual(broker.ackBatchSizes, [5, 3, 4]);
  const ops = broker.log.map((entry) => entry.op);
  assert.deepEqual(ops, ['pull', 'ack', 'ack', 'pull', 'ack']);
  assert.deepEqual(summary, { ...ZERO, processed: 10, duplicates: 1, expired: 1 });

  // Sub-case B: non-duplicate ack returning expired or not_found blocks its orderingKey for later
  // messages (including in subsequent pulls) while keeping distinct keys unblocked.
  {
    const clockB = new VirtualClock();
    const brokerB = new FakeBroker(clockB, [
      {
        messages: [
          makeDelivery('k1-ok', { orderingKey: 'k1' }),
          makeDelivery('k2-nf', { orderingKey: 'k2' }),
        ],
        hasMore: true,
      },
      {
        messages: [
          makeDelivery('k1-next', { orderingKey: 'k1' }),
          makeDelivery('k2-next', { orderingKey: 'k2' }),
          makeDelivery('k3-ok', { orderingKey: 'k3' }),
        ],
        hasMore: false,
      },
    ]);
    brokerB.forceExpireReceipt.add('r-k1-ok-1');
    brokerB.forceNotFoundReceipt.add('r-k2-nf-1');
    const inboxB = new MemoryInbox();
    const handledB: string[] = [];
    const summaryB = await clockB.run(() =>
      consumeMessages({
        client: new RelayClient(brokerB.transport),
        subscription: 'orders',
        inbox: inboxB,
        clock: clockB,
        handler: (e) => {
          handledB.push(e.id);
        },
      }),
    );
    assert.deepEqual(handledB, ['k1-ok', 'k2-nf', 'k3-ok']);
    assert.equal(inboxB.has('k1-ok'), true);
    assert.equal(inboxB.has('k2-nf'), true);
    assert.deepEqual(summaryB, { ...ZERO, processed: 1, expired: 2, deferred: 2 });
    assert.deepEqual(
      brokerB.nacked.map((n) => [n.id, n.delaySeconds]),
      [
        ['k1-next', 0],
        ['k2-next', 0],
      ],
    );
  }

  // Sub-case C1: queued acks (processed and duplicate) that expire while waiting behind a retrying
  // earlier ack batch are dropped before calling client.ack; a dropped processed ack blocks its key.
  {
    const clockC = new VirtualClock();
    const brokerC = new FakeBroker(clockC, [
      {
        messages: [
          ...Array.from({ length: 6 }, (_, i) =>
            makeDelivery(`a${i + 1}`, {
              orderingKey: 'ka',
              leaseUntilMs: 20_000,
              maxLeaseUntilMs: 40_000,
            }),
          ),
          makeDelivery('a7-exp', { orderingKey: 'k7', leaseUntilMs: 500, maxLeaseUntilMs: 500 }),
          makeDelivery('a8-dup', { orderingKey: 'k7', leaseUntilMs: 500, maxLeaseUntilMs: 500 }),
        ],
        hasMore: true,
      },
      {
        messages: [
          makeDelivery('k7-after', {
            orderingKey: 'k7',
            leaseUntilMs: 20_000,
            maxLeaseUntilMs: 40_000,
          }),
        ],
        hasMore: false,
      },
    ]);
    let retriedAck = false;
    brokerC.hook = (req) => {
      if (req.op === 'ack' && req.receipts.includes('r-a1-1') && !retriedAck) {
        retriedAck = true;
        return { status: 429, retryAfterMs: 1_000 };
      }
    };
    const inboxC = new MemoryInbox(['a8-dup']);
    const handledC: string[] = [];
    const summaryC = await clockC.run(() =>
      consumeMessages({
        client: new RelayClient(brokerC.transport),
        subscription: 'orders',
        inbox: inboxC,
        clock: clockC,
        concurrency: 2,
        renewBeforeMs: 100,
        handler: async (e) => {
          handledC.push(e.id);
          if (e.id === 'a7-exp') await clockC.sleep(100);
        },
      }),
    );
    assert.equal(retriedAck, true);
    assert.deepEqual(summaryC, { ...ZERO, processed: 6, duplicates: 1, deferred: 1, expired: 1 });
    assert.equal(inboxC.has('a7-exp'), true);
    assert.equal(handledC.includes('k7-after'), false);
    const sentAckReceipts = brokerC.log.flatMap((e) => (e.req.op === 'ack' ? e.req.receipts : []));
    assert.equal(sentAckReceipts.includes('r-a6-1'), true);
    assert.equal(sentAckReceipts.includes('r-a7-exp-1'), false);
    assert.equal(sentAckReceipts.includes('r-a8-dup-1'), false);
    assert.deepEqual(
      brokerC.nacked.map((n) => [n.id, n.delaySeconds]),
      [['k7-after', 0]],
    );
  }

  // Sub-case C2: queued nacks (retried and deferred) that expire while waiting behind a retrying
  // earlier nack batch are dropped before calling client.nack and counted as expired.
  {
    const clockN = new VirtualClock();
    const brokerN = new FakeBroker(clockN, [
      {
        messages: [
          ...Array.from({ length: 6 }, (_, i) =>
            makeDelivery(`n${i + 1}`, {
              orderingKey: 'ka',
              leaseUntilMs: 20_000,
              maxLeaseUntilMs: 40_000,
            }),
          ),
          makeDelivery('n7-exp', { orderingKey: 'k7', leaseUntilMs: 500, maxLeaseUntilMs: 500 }),
          makeDelivery('n8-def', { orderingKey: 'k7', leaseUntilMs: 500, maxLeaseUntilMs: 500 }),
        ],
        hasMore: false,
      },
    ]);
    let retriedNack = false;
    brokerN.hook = (req) => {
      if (req.op === 'nack' && req.items.some((i) => i.receipt === 'r-n1-1') && !retriedNack) {
        retriedNack = true;
        return { status: 429, retryAfterMs: 1_000 };
      }
    };
    const summaryN = await clockN.run(() =>
      consumeMessages({
        client: new RelayClient(brokerN.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock: clockN,
        concurrency: 2,
        renewBeforeMs: 100,
        handler: async (e) => {
          if (e.id === 'n1') throw new Error('fail-ka');
          if (e.id === 'n7-exp') {
            await clockN.sleep(100);
            throw new Error('fail-k7');
          }
        },
      }),
    );
    assert.equal(retriedNack, true);
    assert.deepEqual(summaryN, { ...ZERO, retried: 1, deferred: 5, expired: 2 });
    const sentNackReceipts = brokerN.log.flatMap((e) =>
      e.req.op === 'nack' ? e.req.items.map((i) => i.receipt) : [],
    );
    assert.equal(sentNackReceipts.includes('r-n6-1'), true);
    assert.equal(sentNackReceipts.includes('r-n7-exp-1'), false);
    assert.equal(sentNackReceipts.includes('r-n8-def-1'), false);
  }
});

test('decodes UTF-8 JSON payloads including primitives and copies attributes', async () => {
  const clock = new VirtualClock();
  const originalAttrs = { city: 'Zürich', keep: 'yes' };
  const broker = new FakeBroker(clock, [
    {
      messages: [
        makeDelivery('m1', { json: { text: 'Zürich 😀', n: 1 }, attributes: originalAttrs }),
        makeDelivery('m2', { json: 0 }),
        makeDelivery('m3', { json: false }),
        makeDelivery('m4', { json: null }),
        makeDelivery('m5', { json: '' }),
      ],
      hasMore: false,
    },
  ]);
  const events: MessageEvent[] = [];
  const summary = await clock.run(() =>
    consumeMessages({
      client: new RelayClient(broker.transport),
      subscription: 'orders',
      inbox: new MemoryInbox(),
      clock,
      handler: (event) => {
        events.push({ ...event, attributes: { ...event.attributes } });
        event.attributes.keep = 'mutated';
        event.attributes.extra = 'added';
      },
    }),
  );
  assert.deepEqual(summary, { ...ZERO, processed: 5 });
  assert.deepEqual(
    events.map((e) => e.payload),
    [{ text: 'Zürich 😀', n: 1 }, 0, false, null, ''],
  );
  assert.deepEqual(originalAttrs, { city: 'Zürich', keep: 'yes' });
});

test('skips duplicates across pulls and within the same batch without blocking key', async () => {
  const clock = new VirtualClock();
  const broker = new FakeBroker(clock, [
    {
      messages: [
        makeDelivery('old', { receipt: 'r-old', orderingKey: 'k1' }),
        makeDelivery('m1', { receipt: 'r-m1-a', orderingKey: 'k1' }),
        makeDelivery('m1', { receipt: 'r-m1-b', orderingKey: 'k1' }),
      ],
      hasMore: true,
    },
    {
      messages: [
        makeDelivery('m1', { receipt: 'r-m1-c', orderingKey: 'k1' }),
        makeDelivery('m2', { receipt: 'r-m2', orderingKey: 'k1' }),
      ],
      hasMore: false,
    },
  ]);
  broker.forceExpireReceipt.add('r-old');
  const inbox = new MemoryInbox(['old']);
  const handled: string[] = [];
  const summary = await clock.run(() =>
    consumeMessages({
      client: new RelayClient(broker.transport),
      subscription: 'orders',
      inbox,
      clock,
      handler: (e) => {
        handled.push(e.id);
      },
    }),
  );
  assert.deepEqual(handled, ['m1', 'm2']);
  assert.deepEqual(summary, { ...ZERO, processed: 2, duplicates: 3 });
  assert.deepEqual(broker.acked.sort(), ['m1', 'm1', 'm1', 'm2']);
});

test('records processed messages in inbox before acknowledging or aborting', async () => {
  const clock = new VirtualClock();
  const broker = new FakeBroker(clock, [
    {
      messages: [makeDelivery('m1'), makeDelivery('m2'), makeDelivery('m3')],
      hasMore: false,
    },
  ]);
  const inbox = new MemoryInbox();
  let seenAtAck: string[] = [];
  broker.hook = (req) => {
    if (req.op === 'ack') {
      seenAtAck = inbox.all().sort();
      return { status: 403, message: 'revoked' };
    }
  };
  await assert.rejects(
    () =>
      clock.run(() =>
        consumeMessages({
          client: new RelayClient(broker.transport),
          subscription: 'orders',
          inbox,
          clock,
          handler: () => {},
        }),
      ),
    RelayAuthError,
  );
  assert.deepEqual(seenAtAck, ['m1', 'm2', 'm3']);
  assert.deepEqual(inbox.all().sort(), ['m1', 'm2', 'm3']);
});

test('dead-letters invalid UTF-8 and invalid JSON immediately without blocking key', async () => {
  const clock = new VirtualClock();
  const broker = new FakeBroker(clock, [
    {
      messages: [
        makeDelivery('dup-bad', { payload: Uint8Array.from([0xff, 0xfe]), orderingKey: 'k1' }),
        // 0x22 0xff 0x22 becomes a valid JSON string with U+FFFD unless UTF-8 decoding is strict.
        makeDelivery('bad-utf8', { payload: Uint8Array.from([0x22, 0xff, 0x22]), orderingKey: 'k1' }),
        makeDelivery('bad-json', { payload: Buffer.from('{oops', 'utf8'), orderingKey: 'k1' }),
        makeDelivery('good', { orderingKey: 'k1', json: { ok: true } }),
      ],
      hasMore: false,
    },
  ]);
  const inbox = new MemoryInbox(['dup-bad']);
  let dupAckDoneAt = -1;
  let badUtf8DlStartAt = -1;
  const origTransport = broker.transport;
  broker.transport = async (req) => {
    if (req.op === 'deadLetter' && req.receipt === 'r-bad-utf8-1') badUtf8DlStartAt = clock.now();
    const res = await origTransport(req);
    if (req.op === 'ack' && req.receipts.includes('r-dup-bad-1')) {
      await clock.sleep(50);
      dupAckDoneAt = clock.now();
    }
    return res;
  };
  const handled: string[] = [];
  const summary = await clock.run(() =>
    consumeMessages({
      client: new RelayClient(broker.transport),
      subscription: 'orders',
      inbox,
      clock,
      handler: (e) => {
        handled.push(e.id);
      },
    }),
  );
  assert.deepEqual(handled, ['good']);
  assert.deepEqual(summary, { ...ZERO, processed: 1, duplicates: 1, deadLettered: 2 });
  const dupAckIdx = broker.log.findIndex(
    (e) => e.req.op === 'ack' && e.req.receipts.includes('r-dup-bad-1'),
  );
  const badUtf8DlIdx = broker.log.findIndex(
    (e) => e.req.op === 'deadLetter' && e.req.receipt === 'r-bad-utf8-1',
  );
  assert.ok(dupAckIdx >= 0 && badUtf8DlIdx >= 0 && dupAckIdx < badUtf8DlIdx);
  assert.ok(dupAckDoneAt >= 50 && badUtf8DlStartAt >= dupAckDoneAt);
  assert.deepEqual(
    broker.deadLettered.map((d) => [d.id, d.reason]),
    [
      ['bad-utf8', 'invalid payload'],
      ['bad-json', 'invalid payload'],
    ],
  );
});

test('dead-letters permanent errors and truncates long UTF-8 reasons safely', async () => {
  const clock = new VirtualClock();
  const emojiMsg = `bad:${'😀'.repeat(40)}`; // 4 + 160 = 164 bytes; max 120 -> 4 + 29*4 = 120 bytes
  const cjkMsg = `x${'漢'.repeat(50)}`; // 1 + 150 bytes; 1 + 39*3 = 118 bytes (must not cut 40th char)
  const broker = new FakeBroker(clock, [
    {
      messages: [
        makeDelivery('m1', { orderingKey: 'k1', attempt: 1 }),
        makeDelivery('m2', { orderingKey: 'k1', attempt: 1 }),
        makeDelivery('m3', { orderingKey: 'k1', attempt: 1 }),
        makeDelivery('m4', { orderingKey: 'k1', attempt: 1 }),
      ],
      hasMore: false,
    },
  ]);
  const handled: string[] = [];
  const summary = await clock.run(() =>
    consumeMessages({
      client: new RelayClient(broker.transport),
      subscription: 'orders',
      inbox: new MemoryInbox(),
      clock,
      handler: (e) => {
        handled.push(e.id);
        if (e.id === 'm1') throw new PermanentError(emojiMsg);
        if (e.id === 'm2') throw new PermanentError(cjkMsg);
        if (e.id === 'm3') throw new PermanentError('');
      },
    }),
  );
  assert.deepEqual(handled, ['m1', 'm2', 'm3', 'm4']);
  assert.deepEqual(summary, { ...ZERO, processed: 1, deadLettered: 3 });
  const r1 = broker.deadLettered.find((d) => d.id === 'm1')!.reason;
  const r2 = broker.deadLettered.find((d) => d.id === 'm2')!.reason;
  const r3 = broker.deadLettered.find((d) => d.id === 'm3')!.reason;
  assert.equal(r1, `bad:${'😀'.repeat(29)}`);
  assert.equal(r2, `x${'漢'.repeat(39)}`);
  assert.equal(r3, 'permanent error');
  assert.ok(Buffer.byteLength(r1, 'utf8') <= MAX_DEAD_LETTER_REASON_BYTES);
  assert.ok(Buffer.byteLength(r2, 'utf8') <= MAX_DEAD_LETTER_REASON_BYTES);
  assert.equal(r2.includes('\uFFFD'), false);

  // Waiting ack must be flushed and finished before calling deadLetter on PermanentError.
  {
    const clock2 = new VirtualClock();
    const broker2 = new FakeBroker(clock2, [
      {
        messages: [makeDelivery('ok'), makeDelivery('perm')],
        hasMore: false,
      },
    ]);
    let ackDoneAt = -1;
    let dlStartAt = -1;
    const origTransport = broker2.transport;
    broker2.transport = async (req) => {
      if (req.op === 'deadLetter') dlStartAt = clock2.now();
      const res = await origTransport(req);
      if (req.op === 'ack') {
        await clock2.sleep(50);
        ackDoneAt = clock2.now();
      }
      return res;
    };
    const summary2 = await clock2.run(() =>
      consumeMessages({
        client: new RelayClient(broker2.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock: clock2,
        handler: (e) => {
          if (e.id === 'perm') throw new PermanentError('nope');
        },
      }),
    );
    assert.deepEqual(summary2, { ...ZERO, processed: 1, deadLettered: 1 });
    assert.ok(ackDoneAt >= 50 && dlStartAt >= ackDoneAt);
  }
});

test('retries temporary errors with capped exponential backoff until maxAttempts', async () => {
  // Default maxAttempts = 3 (1-based attempt: 1->nack 1, 2->nack 2, 3->deadLetter)
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('a1', { attempt: 1 }),
          makeDelivery('a2', { attempt: 2 }),
          makeDelivery('a3', { attempt: 3 }),
          makeDelivery('a4', { attempt: 4 }),
          makeDelivery('a5', { attempt: 3 }),
        ],
        hasMore: false,
      },
    ]);
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        handler: (e) => {
          if (e.id === 'a3') throw new Error('db down');
          if (e.id === 'a4') throw new Error('');
          if (e.id === 'a5') throw 'raw-boom';
          throw new Error('try again');
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, retried: 2, deadLettered: 3 });
    assert.deepEqual(
      broker.nacked.map((n) => [n.id, n.delaySeconds]),
      [
        ['a1', 1],
        ['a2', 2],
      ],
    );
    assert.deepEqual(
      broker.deadLettered.map((d) => [d.id, d.reason]),
      [
        ['a3', 'db down'],
        ['a4', 'max attempts reached'],
        ['a5', 'raw-boom'],
      ],
    );
  }
  // Custom backoff and SDK MAX_NACK_DELAY_SECONDS cap (300)
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('b1', { attempt: 1 }),
          makeDelivery('b2', { attempt: 2 }),
          makeDelivery('b3', { attempt: 3 }),
          makeDelivery('b4', { attempt: 10 }),
        ],
        hasMore: false,
      },
    ]);
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        maxAttempts: 20,
        baseRetryDelaySeconds: 5,
        maxRetryDelaySeconds: 12,
        handler: () => {
          throw new Error('later');
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, retried: 4 });
    assert.deepEqual(
      broker.nacked.map((n) => [n.id, n.delaySeconds]),
      [
        ['b1', 5],
        ['b2', 10],
        ['b3', 12],
        ['b4', 12],
      ],
    );
  }
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      { messages: [makeDelivery('c1', { attempt: 10 })], hasMore: false },
    ]);
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        maxAttempts: 20,
        baseRetryDelaySeconds: 10,
        maxRetryDelaySeconds: 9999,
        handler: () => {
          throw new Error('later');
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, retried: 1 });
    assert.deepEqual(broker.nacked[0].delaySeconds, 300);
  }
  // Waiting ack must be flushed and finished before calling deadLetter at maxAttempts.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [makeDelivery('ok'), makeDelivery('exhausted', { attempt: 3 })],
        hasMore: false,
      },
    ]);
    let ackDoneAt = -1;
    let dlStartAt = -1;
    const origTransport = broker.transport;
    broker.transport = async (req) => {
      if (req.op === 'deadLetter') dlStartAt = clock.now();
      const res = await origTransport(req);
      if (req.op === 'ack') {
        await clock.sleep(50);
        ackDoneAt = clock.now();
      }
      return res;
    };
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        handler: (e) => {
          if (e.id === 'exhausted') throw new Error('still failing');
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, processed: 1, deadLettered: 1 });
    assert.ok(ackDoneAt >= 50 && dlStartAt >= ackDoneAt);
  }
});

test('blocks later messages of the same key on failure, flushes acks first, and batches nacks', async () => {
  const clock = new VirtualClock();
  const broker = new FakeBroker(clock, [
    {
      messages: [
        makeDelivery('m0', { orderingKey: 'k1' }),
        makeDelivery('m1', { orderingKey: 'k1' }),
        makeDelivery('m2', { orderingKey: 'k1' }),
        makeDelivery('m3', { orderingKey: 'k2' }),
        makeDelivery('m4', { orderingKey: 'k1' }),
        makeDelivery('m5', { orderingKey: 'k1' }),
        makeDelivery('m6', { orderingKey: 'k1' }),
        makeDelivery('m7', { orderingKey: 'k1' }),
      ],
      hasMore: true,
    },
    {
      messages: [
        makeDelivery('m8', { orderingKey: 'k1' }),
        makeDelivery('m9', { orderingKey: null }),
      ],
      hasMore: false,
    },
  ]);
  const handled: string[] = [];
  const summary = await clock.run(() =>
    consumeMessages({
      client: new RelayClient(broker.transport),
      subscription: 'orders',
      inbox: new MemoryInbox(),
      clock,
      handler: (e) => {
        handled.push(e.id);
        if (e.id === 'm1') throw new Error('transient');
      },
    }),
  );
  assert.deepEqual(handled, ['m0', 'm1', 'm3', 'm9']);
  assert.deepEqual(summary, { ...ZERO, processed: 3, retried: 1, deferred: 6 });
  assert.deepEqual(broker.nackBatchSizes, [5, 1, 1]);
  assert.deepEqual(
    broker.nacked.map((n) => [n.id, n.delaySeconds]),
    [
      ['m1', 1],
      ['m2', 0],
      ['m4', 0],
      ['m5', 0],
      ['m6', 0],
      ['m7', 0],
      ['m8', 0],
    ],
  );
  const firstAckIdx = broker.log.findIndex((entry) => entry.op === 'ack');
  const firstNackIdx = broker.log.findIndex((entry) => entry.op === 'nack');
  assert.ok(firstAckIdx >= 0 && firstNackIdx >= 0 && firstAckIdx < firstNackIdx);

  // Positional matching on reversed nack reply swaps expired retried with deferred.
  const clock2 = new VirtualClock();
  const broker2 = new FakeBroker(clock2, [
    {
      messages: [
        makeDelivery('x1', { orderingKey: 'k1' }),
        makeDelivery('x2', { orderingKey: 'k1' }),
      ],
      hasMore: false,
    },
  ]);
  broker2.forceExpireReceipt.add('r-x1-1');
  const summary2 = await clock2.run(() =>
    consumeMessages({
      client: new RelayClient(broker2.transport),
      subscription: 'orders',
      inbox: new MemoryInbox(),
      clock: clock2,
      handler: () => {
        throw new Error('fail');
      },
    }),
  );
  assert.deepEqual(summary2, { ...ZERO, expired: 1, deferred: 1 });
});

test('keeps ordering key blocked when deadLetter returns expired or lease expired before start', async () => {
  const clock = new VirtualClock(10_000);
  const broker = new FakeBroker(clock, [
    {
      messages: [
        makeDelivery('pre-exp', { orderingKey: 'k1', leaseUntilMs: 10_000, maxLeaseUntilMs: 20_000 }),
        makeDelivery('after-exp', { orderingKey: 'k1', leaseUntilMs: 20_000, maxLeaseUntilMs: 40_000 }),
        makeDelivery('dl-exp', { orderingKey: 'k2', leaseUntilMs: 20_000, maxLeaseUntilMs: 40_000 }),
        makeDelivery('after-dl', { orderingKey: 'k2', leaseUntilMs: 20_000, maxLeaseUntilMs: 40_000 }),
      ],
      hasMore: false,
    },
  ]);
  broker.forceExpireReceipt.add('r-dl-exp-1');
  const handled: string[] = [];
  const summary = await clock.run(() =>
    consumeMessages({
      client: new RelayClient(broker.transport),
      subscription: 'orders',
      inbox: new MemoryInbox(),
      clock,
      handler: (e) => {
        handled.push(e.id);
        if (e.id === 'dl-exp') throw new PermanentError('nope');
      },
    }),
  );
  assert.deepEqual(handled, ['dl-exp']);
  assert.deepEqual(summary, { ...ZERO, expired: 2, deferred: 2 });
  // pre-exp must never be sent to ack/nack/deadLetter.
  const touchedPreExp = broker.log.some((entry) => {
    if (entry.req.op === 'ack' || entry.req.op === 'extend') return entry.req.receipts.includes('r-pre-exp-1');
    if (entry.req.op === 'nack') return entry.req.items.some((i) => i.receipt === 'r-pre-exp-1');
    if (entry.req.op === 'deadLetter') return entry.req.receipt === 'r-pre-exp-1';
    return false;
  });
  assert.equal(touchedPreExp, false);
  assert.deepEqual(
    broker.nacked.map((n) => [n.id, n.delaySeconds]),
    [
      ['after-exp', 0],
      ['after-dl', 0],
    ],
  );
});

test('extends slow handler leases in seconds and uses rotated receipts and returned deadlines', async () => {
  const clock = new VirtualClock(0);
  const broker = new FakeBroker(clock, [
    {
      messages: [makeDelivery('slow', { leaseUntilMs: 10_000, maxLeaseUntilMs: 50_000 })],
      hasMore: false,
    },
  ]);
  // Initial lease 10_000, renewBefore 2_000, extendBy 10s.
  // Renew 1 at 8_000 -> deadline becomes 18_000 (NOT 20_000!).
  // Renew 2 at 16_000 -> deadline becomes 26_000.
  // Handler finishes at 22_000 -> ack succeeds with v3 receipt!
  let pendingAfter = -1;
  const summary = await clock.run(async () => {
    const res = await consumeMessages({
      client: new RelayClient(broker.transport),
      subscription: 'orders',
      inbox: new MemoryInbox(),
      clock,
      renewBeforeMs: 2_000,
      extendBySeconds: 10,
      handler: async () => {
        await clock.sleep(22_000);
      },
    });
    pendingAfter = clock.pending();
    return res;
  });
  assert.deepEqual(summary, { ...ZERO, processed: 1 });
  assert.deepEqual(broker.extendSeconds, [10, 10]);
  const extendTimes = broker.log.filter((e) => e.op === 'extend').map((e) => e.at);
  assert.deepEqual(extendTimes, [8_000, 16_000]);
  assert.equal(broker.acked.length, 1);
  assert.equal(pendingAfter, 0);

  // extendBySeconds is truncated to a whole second and clamped to [MIN_EXTEND_SECONDS, MAX_EXTEND_SECONDS].
  for (const [raw, expected] of [
    [1, 2],
    [99, 15],
    [5.9, 5],
  ] as const) {
    const clockC = new VirtualClock(0);
    const brokerC = new FakeBroker(clockC, [
      {
        messages: [makeDelivery('m1', { leaseUntilMs: 10_000, maxLeaseUntilMs: 50_000 })],
        hasMore: false,
      },
    ]);
    let pendingC = -1;
    const summaryC = await clockC.run(async () => {
      const res = await consumeMessages({
        client: new RelayClient(brokerC.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock: clockC,
        renewBeforeMs: 1_000,
        extendBySeconds: raw,
        handler: async () => {
          await clockC.sleep(9_500);
        },
      });
      pendingC = clockC.pending();
      return res;
    });
    assert.deepEqual(summaryC, { ...ZERO, processed: 1 });
    assert.deepEqual(brokerC.extendSeconds, [expected]);
    assert.equal(pendingC, 0);
  }
});

test('extends waiting messages in batches up to SDK limit and handles partial expiry', async () => {
  const clock = new VirtualClock(0);
  const messages = Array.from({ length: 6 }, (_, i) =>
    makeDelivery(`m${i + 1}`, {
      orderingKey: i === 2 ? 'k3' : null,
      leaseUntilMs: 10_000,
      maxLeaseUntilMs: 40_000,
    }),
  );
  const broker = new FakeBroker(clock, [{ messages, hasMore: false }]);
  broker.forceExpireReceipt.add('r-m3-1');
  const handled: string[] = [];
  const summary = await clock.run(() =>
    consumeMessages({
      client: new RelayClient(broker.transport),
      subscription: 'orders',
      inbox: new MemoryInbox(),
      clock,
      renewBeforeMs: 2_000,
      extendBySeconds: 10,
      handler: async (e) => {
        handled.push(e.id);
        if (e.id === 'm1') await clock.sleep(11_000);
      },
    }),
  );
  assert.deepEqual(handled, ['m1', 'm2', 'm4', 'm5', 'm6']);
  assert.deepEqual(summary, { ...ZERO, processed: 5, expired: 1 });
  assert.deepEqual(broker.extendBatchSizes, [4, 2]);
  assert.ok(broker.extendBatchSizes.every((size) => size <= MAX_EXTEND_BATCH));
});

test('flushes waiting acks and nacks at renewal window instead of extending them', async () => {
  // Waiting ack flushed at t = 8_000 instead of extended
  {
    const clock = new VirtualClock(0);
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('fast', { leaseUntilMs: 10_000, maxLeaseUntilMs: 30_000 }),
          makeDelivery('slow', { leaseUntilMs: 10_000, maxLeaseUntilMs: 30_000 }),
        ],
        hasMore: false,
      },
    ]);
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 2_000,
        extendBySeconds: 10,
        handler: async (e) => {
          if (e.id === 'slow') await clock.sleep(9_000);
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, processed: 2 });
    const extendedReceipts = broker.log.flatMap((e) => (e.req.op === 'extend' ? e.req.receipts : []));
    assert.equal(extendedReceipts.includes('r-fast-1'), false);
    assert.deepEqual(extendedReceipts, ['r-slow-1']);
    const ackAt = broker.log.find((e) => e.req.op === 'ack' && e.req.receipts.includes('r-fast-1'))?.at;
    assert.equal(ackAt, 8_000);
  }
  // Waiting nack flushed at t = 8_000 instead of extended
  {
    const clock = new VirtualClock(0);
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('fail', { orderingKey: 'k1', leaseUntilMs: 10_000, maxLeaseUntilMs: 30_000 }),
          makeDelivery('slow', { orderingKey: 'k2', leaseUntilMs: 10_000, maxLeaseUntilMs: 30_000 }),
        ],
        hasMore: false,
      },
    ]);
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 2_000,
        extendBySeconds: 10,
        handler: async (e) => {
          if (e.id === 'fail') throw new Error('boom');
          if (e.id === 'slow') await clock.sleep(9_000);
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, processed: 1, retried: 1 });
    const extendedReceipts = broker.log.flatMap((e) => (e.req.op === 'extend' ? e.req.receipts : []));
    assert.equal(extendedReceipts.includes('r-fail-1'), false);
    assert.equal(broker.nacked[0].at, 8_000);
  }
});

test('stops extending at maxLeaseUntilMs and handles capped status without looping', async () => {
  // Sub-case A: extended once to hit maxLeaseUntilMs = 15_000, finishes at 14_000.
  {
    const clock = new VirtualClock(0);
    const broker = new FakeBroker(clock, [
      {
        messages: [makeDelivery('m1', { leaseUntilMs: 10_000, maxLeaseUntilMs: 15_000 })],
        hasMore: false,
      },
    ]);
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 2_000,
        extendBySeconds: 10,
        handler: async () => {
          await clock.sleep(14_000);
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, processed: 1 });
    assert.equal(broker.extendBatchSizes.length, 1);
  }
  // Sub-case B: broker returns 'capped' without nextReceipt; receipt stays valid and no second extend.
  {
    const clock = new VirtualClock(0);
    const broker = new FakeBroker(clock, [
      {
        messages: [makeDelivery('m1', { leaseUntilMs: 10_000, maxLeaseUntilMs: 30_000 })],
        hasMore: false,
      },
    ]);
    broker.forceCappedReceipt.add('r-m1-1');
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 2_000,
        extendBySeconds: 10,
        handler: async () => {
          await clock.sleep(9_000);
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, processed: 1 });
    assert.equal(broker.extendBatchSizes.length, 1);
    const ackReq = broker.log.find((e) => e.req.op === 'ack')!.req;
    assert.equal(ackReq.op, 'ack');
    assert.deepEqual(ackReq.receipts, ['r-m1-1']);
  }
  // Sub-case C: handler finishes after maxLeaseUntilMs -> inbox recorded, no ack, expired, key blocked.
  {
    const clock = new VirtualClock(0);
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('m1', { orderingKey: 'k1', leaseUntilMs: 10_000, maxLeaseUntilMs: 15_000 }),
          makeDelivery('m2', { orderingKey: 'k1', leaseUntilMs: 10_000, maxLeaseUntilMs: 40_000 }),
        ],
        hasMore: false,
      },
    ]);
    const inbox = new MemoryInbox();
    const handled: string[] = [];
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox,
        clock,
        renewBeforeMs: 2_000,
        extendBySeconds: 10,
        handler: async (e) => {
          handled.push(e.id);
          await clock.sleep(15_500);
        },
      }),
    );
    assert.deepEqual(handled, ['m1']);
    assert.equal(inbox.has('m1'), true);
    assert.equal(broker.log.some((e) => e.op === 'ack'), false);
    assert.deepEqual(summary, { ...ZERO, expired: 1, deferred: 1 });
  }
});

test('waits for an in-flight extend before finalizing a message', async () => {
  for (const mode of ['ack', 'deadLetter'] as const) {
    const clock = new VirtualClock(0);
    const broker = new FakeBroker(clock, [
      {
        messages: [makeDelivery('m1', { leaseUntilMs: 10_000, maxLeaseUntilMs: 40_000 })],
        hasMore: false,
      },
    ]);
    const origTransport = broker.transport;
    broker.transport = async (req) => {
      const res = await origTransport(req);
      if (req.op === 'extend') {
        await clock.sleep(1_000); // reply arrives at t = 9_000 after receipt rotated at t = 8_000
      }
      return res;
    };
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 2_000,
        extendBySeconds: 10,
        handler: async () => {
          await clock.sleep(8_500); // finishes while extend is in flight!
          if (mode === 'deadLetter') throw new PermanentError('bad');
        },
      }),
    );
    if (mode === 'ack') {
      assert.deepEqual(summary, { ...ZERO, processed: 1 });
      const ackEvent = broker.log.find((e) => e.op === 'ack')!;
      assert.equal(ackEvent.at, 9_000);
      assert.equal(ackEvent.req.op, 'ack');
      assert.notEqual(ackEvent.req.receipts[0], 'r-m1-1');
    } else {
      assert.deepEqual(summary, { ...ZERO, deadLettered: 1 });
      const dlEvent = broker.log.find((e) => e.op === 'deadLetter')!;
      assert.equal(dlEvent.at, 9_000);
      assert.equal(dlEvent.req.op, 'deadLetter');
      assert.notEqual(dlEvent.req.receipt, 'r-m1-1');
    }
  }
});

test('retries transient SDK errors without sleeping after the last try', async () => {
  // 1. Succeeds on 3rd try with exact waits (503 -> 1000ms, 429 -> retryAfterMs).
  {
    const clock = new VirtualClock(0);
    const broker = new FakeBroker(clock, [
      { messages: [makeDelivery('m1', { leaseUntilMs: 20_000 })], hasMore: false },
    ]);
    let pullTries = 0;
    let ackTries = 0;
    broker.hook = (req) => {
      if (req.op === 'pull') {
        pullTries += 1;
        if (pullTries === 1) return { status: 503 };
        if (pullTries === 2) return { status: 429, retryAfterMs: 350 };
      }
      if (req.op === 'ack') {
        ackTries += 1;
        if (ackTries === 1) return { status: 429, retryAfterMs: 250 };
        if (ackTries === 2) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
      }
    };
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        handler: () => {},
      }),
    );
    assert.deepEqual(summary, { ...ZERO, processed: 1 });
    assert.deepEqual(
      broker.log.map((e) => [e.op, e.at]),
      [
        ['pull', 0],
        ['pull', 1_000],
        ['pull', 1_350],
        ['ack', 1_350],
        ['ack', 1_600],
        ['ack', 2_600],
      ],
    );
  }
  // 2. Gives up on 3rd failed pull with no wait after the last try.
  {
    const clock = new VirtualClock(0);
    const broker = new FakeBroker(clock, []);
    broker.hook = () => ({ status: 429, retryAfterMs: 500 });
    await assert.rejects(
      () =>
        clock.run(() =>
          consumeMessages({
            client: new RelayClient(broker.transport),
            subscription: 'orders',
            inbox: new MemoryInbox(),
            clock,
            handler: () => {},
          }),
        ),
      RateLimitedError,
    );
    assert.equal(broker.log.length, 3);
    assert.equal(clock.now(), 1_000);
  }
  // 3. Gives up on 3rd failed ack and rethrows RelayUnavailableError without a 3rd wait.
  {
    const clock = new VirtualClock(0);
    const broker = new FakeBroker(clock, [
      { messages: [makeDelivery('m1', { leaseUntilMs: 20_000 })], hasMore: false },
    ]);
    broker.hook = (req) => (req.op === 'ack' ? { status: 503 } : undefined);
    await assert.rejects(
      () =>
        clock.run(() =>
          consumeMessages({
            client: new RelayClient(broker.transport),
            subscription: 'orders',
            inbox: new MemoryInbox(),
            clock,
            handler: () => {},
          }),
        ),
      RelayUnavailableError,
    );
    assert.equal(broker.log.filter((e) => e.op === 'ack').length, 3);
    assert.equal(clock.now(), 2_000);
  }
  // 4. Exhausted extend retries do not crash the run; ack still succeeds if finished before deadline.
  {
    const clock = new VirtualClock(0);
    const broker = new FakeBroker(clock, [
      { messages: [makeDelivery('m1', { leaseUntilMs: 10_000, maxLeaseUntilMs: 30_000 })], hasMore: false },
    ]);
    broker.hook = (req) => (req.op === 'extend' ? { status: 503 } : undefined);
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 4_000,
        extendBySeconds: 10,
        handler: async () => {
          await clock.sleep(9_000);
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, processed: 1 });
    assert.equal(broker.log.filter((e) => e.op === 'extend').length, 3);
  }
  // 5. Non-retryable RelayAuthError is not retried.
  {
    const clock = new VirtualClock(0);
    const broker = new FakeBroker(clock, []);
    broker.hook = () => ({ status: 401 });
    await assert.rejects(
      () =>
        clock.run(() =>
          consumeMessages({
            client: new RelayClient(broker.transport),
            subscription: 'orders',
            inbox: new MemoryInbox(),
            clock,
            handler: () => {},
          }),
        ),
      RelayAuthError,
    );
    assert.equal(broker.log.length, 1);
  }
});

test('preserves ordering, deduplication, and summary counts under mixed random trouble', async () => {
  for (let seed = 1; seed <= 80; seed += 1) {
    const rng = mulberry32(seed);
    const clock = new VirtualClock(0);
    const keys: Array<string | null> = ['a', 'b', 'c', null, null];
    const total = 1 + Math.floor(rng() * 18);
    const preSeen = new Set<string>();
    const deliveries: Delivery[] = [];
    const seenIds: string[] = [];
    let seq = 0;

    for (let i = 0; i < total; i += 1) {
      seq += 1;
      const isDup = seenIds.length > 0 && rng() < 0.18;
      const id = isDup ? seenIds[Math.floor(rng() * seenIds.length)] : `m-${seed}-${seq}`;
      if (!isDup) {
        seenIds.push(id);
        if (rng() < 0.1) preSeen.add(id);
      }
      const key = keys[Math.floor(rng() * keys.length)];
      const attempt = 1 + Math.floor(rng() * 4);
      const invalid = rng() < 0.12;
      const payload = invalid
        ? rng() < 0.5
          ? Uint8Array.from([0xff, 0x00])
          : Buffer.from('{bad', 'utf8')
        : encodeJson({ seq, text: 'café' });
      const leaseLen = 4_000 + Math.floor(rng() * 8_000);
      const maxLen = leaseLen + Math.floor(rng() * 12_000);
      deliveries.push({
        id,
        receipt: `r-${seed}-${seq}`,
        orderingKey: key,
        attempt,
        payload,
        attributes: { seq: String(seq) },
        leaseUntilMs: leaseLen,
        maxLeaseUntilMs: maxLen,
      });
    }

    // Split into variable-size pull responses, including occasional empty pulls.
    const pulls: PullSpec[] = [];
    let offset = 0;
    while (offset < deliveries.length) {
      if (rng() < 0.2) {
        pulls.push({ messages: [], hasMore: true });
      }
      const size = 1 + Math.floor(rng() * 8);
      const slice = deliveries.slice(offset, offset + size);
      offset += slice.length;
      pulls.push({ messages: slice, hasMore: offset < deliveries.length });
    }
    if (pulls.length === 0) pulls.push({ messages: [], hasMore: false });

    const maxMessages = rng() < 0.35 ? Math.floor(rng() * (total + 3)) : undefined;
    const broker = new FakeBroker(clock, pulls);
    const pulledDeliveries: Delivery[] = [];
    const origTransport = broker.transport;

    broker.transport = async (req) => {
      if (req.op !== 'pull' && rng() < 0.08) {
        return rng() < 0.5 ? { status: 503 } : { status: 429, retryAfterMs: 100 };
      }
      const res = await origTransport(req);
      if (req.op === 'pull' && res.status === 200) {
        const body = res.body as { messages: Delivery[] };
        // Adjust lease timestamps relative to pull time so later pulls aren't all pre-expired.
        for (const msg of body.messages) {
          const lease = broker.leases.get(msg.receipt);
          if (lease) {
            const dur = msg.leaseUntilMs;
            const maxDur = msg.maxLeaseUntilMs;
            msg.leaseUntilMs = clock.now() + dur;
            msg.maxLeaseUntilMs = clock.now() + maxDur;
            lease.leaseUntilMs = msg.leaseUntilMs;
            lease.maxLeaseUntilMs = msg.maxLeaseUntilMs;
          }
          pulledDeliveries.push(msg);
        }
      }
      return res;
    };

    const inbox = new MemoryInbox(preSeen);
    const succeededIds = new Set(preSeen);
    const blockedByTest = new Set<string>();
    const handledSeqsByKey = new Map<string, number[]>();
    const handledIdCount = new Map<string, number>();

    const concurrency = 1 + Math.floor(rng() * 3);
    const activeIds = new Set<string>();
    const activeKeys = new Set<string>();
    let summary: Summary | undefined;
    let failed = false;
    let pendingAfter = -1;
    try {
      summary = await clock.run(async () => {
        const res = await consumeMessages({
          client: new RelayClient(broker.transport),
          subscription: 'orders',
          inbox,
          clock,
          maxMessages,
          concurrency,
          maxRpcAttempts: 3,
          handler: async (event) => {
            assert.equal(activeIds.has(event.id), false, `seed ${seed} concurrent id ${event.id}`);
            assert.equal(succeededIds.has(event.id), false, `seed ${seed} re-handled ${event.id}`);
            if (event.orderingKey !== null) {
              assert.equal(
                activeKeys.has(event.orderingKey),
                false,
                `seed ${seed} concurrent key ${event.orderingKey}`,
              );
              assert.equal(
                blockedByTest.has(event.orderingKey),
                false,
                `seed ${seed} handled blocked key ${event.orderingKey}`,
              );
              activeKeys.add(event.orderingKey);
              const list = handledSeqsByKey.get(event.orderingKey) ?? [];
              list.push(Number(event.attributes.seq));
              handledSeqsByKey.set(event.orderingKey, list);
            }
            activeIds.add(event.id);
            const count = (handledIdCount.get(event.id) ?? 0) + 1;
            handledIdCount.set(event.id, count);
            try {
              const roll = rng();
              if (roll < 0.25) await clock.sleep(1_000 + Math.floor(rng() * 5_000));
              const outcome = rng();
              if (outcome < 0.15) throw new PermanentError(`perm-${'é'.repeat(Math.floor(rng() * 80))}`);
              if (outcome < 0.35) {
                if (event.attempt < 3 && event.orderingKey !== null) {
                  blockedByTest.add(event.orderingKey);
                }
                throw new Error('temp');
              }
              succeededIds.add(event.id);
            } finally {
              activeIds.delete(event.id);
              if (event.orderingKey !== null) activeKeys.delete(event.orderingKey);
            }
          },
        });
        pendingAfter = clock.pending();
        return res;
      });
    } catch (err) {
      // Transient errors exhausted after 3 tries are allowed when random 503/429 hits 3x in a row.
      if (err instanceof RelayUnavailableError || err instanceof RateLimitedError) {
        failed = true;
      } else {
        throw err;
      }
    }

    if (!failed) {
      assert.equal(pendingAfter, 0, `seed ${seed} leaked timer`);
    }
    if (maxMessages !== undefined) {
      assert.ok(pulledDeliveries.length <= maxMessages, `seed ${seed} over-pulled`);
    }
    if (!failed && summary) {
      assert.equal(sumSummary(summary), pulledDeliveries.length, `seed ${seed} summary mismatch`);
      if (maxMessages === undefined) {
        assert.equal(pulledDeliveries.length, total, `seed ${seed} missed deliveries`);
      }
    }
    for (const [key, seqs] of handledSeqsByKey) {
      assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), `seed ${seed} key ${key} out of order`);
    }
    for (const id of inbox.all()) {
      assert.ok(
        preSeen.has(id) ? (handledIdCount.get(id) ?? 0) === 0 : (handledIdCount.get(id) ?? 0) >= 1,
        `seed ${seed} inbox invariant for ${id}`,
      );
    }
  }
});

test('packs ack, nack, and extend batches within SDK UTF-8 byte limits including rotated receipts', async () => {
  // Sub-case A: 4 ack receipts of 70 UTF-8 bytes each (37 code units; 16 + 70 = 86 bytes).
  // 2 * 86 = 172 <= 256, 3 * 86 = 258 > 256 -> must pack as [2, 2].
  {
    const clock = new VirtualClock();
    const messages = Array.from({ length: 4 }, (_, i) =>
      makeDelivery(`a${i + 1}`, { receipt: `a${i + 1}-${'é'.repeat(33)}x` }),
    );
    assert.equal(Buffer.byteLength(messages[0].receipt, 'utf8'), 70);
    const broker = new FakeBroker(clock, [{ messages, hasMore: false }]);
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        handler: () => {},
      }),
    );
    assert.deepEqual(summary, { ...ZERO, processed: 4 });
    assert.deepEqual(broker.ackBatchSizes, [2, 2]);
  }
  // Sub-case B: 3 nack receipts of 62 UTF-8 bytes each (16 + 62 = 78 ack, + 8 = 86 nack).
  // 3 * 78 = 234 <= 256 (would fit in ack), 3 * 86 = 258 > 256 -> nack must pack as [2, 1].
  {
    const clock = new VirtualClock();
    const messages = Array.from({ length: 3 }, (_, i) =>
      makeDelivery(`n${i + 1}`, { receipt: `n${i + 1}-${'x'.repeat(59)}` }),
    );
    assert.equal(Buffer.byteLength(messages[0].receipt, 'utf8'), 62);
    const broker = new FakeBroker(clock, [{ messages, hasMore: false }]);
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        handler: () => {
          throw new Error('retry');
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, retried: 3 });
    assert.deepEqual(broker.nackBatchSizes, [2, 1]);
  }
  // Sub-case C: 4 short receipts fit in 1 extend at t = 8_000, then rotate to 100-byte receipts
  // (16 + 100 = 116 bytes -> 2 * 116 = 232 <= 256, 3 * 116 = 348 > 256), forcing [2, 2] at t = 16_000.
  {
    const clock = new VirtualClock();
    const messages = Array.from({ length: 4 }, (_, i) =>
      makeDelivery(`e${i + 1}`, { leaseUntilMs: 10_000, maxLeaseUntilMs: 50_000 }),
    );
    const broker = new FakeBroker(clock, [{ messages, hasMore: false }]);
    broker.makeNextReceipt = (delivery, version, seq) =>
      `${delivery.id}-v${version}-${seq}-${'z'.repeat(100)}`.slice(0, 100);
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 2_000,
        extendBySeconds: 10,
        handler: async (event) => {
          if (event.id === 'e1') await clock.sleep(17_000);
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, processed: 4 });
    assert.deepEqual(broker.extendBatchSizes, [4, 2, 2]);
    assert.deepEqual(broker.ackBatchSizes, [2, 2]);
  }
});

test('runs distinct keys concurrently while serializing same key and same message id', async () => {
  // Sub-case A: concurrency = 2, distinct keys overlap while same key stays ordered.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('m1', { orderingKey: 'k1', leaseUntilMs: 20_000 }),
          makeDelivery('m2', { orderingKey: 'k1', leaseUntilMs: 20_000 }),
          makeDelivery('m3', { orderingKey: 'k2', leaseUntilMs: 20_000 }),
          makeDelivery('m4', { orderingKey: 'k3', leaseUntilMs: 20_000 }),
          makeDelivery('m5', { orderingKey: null, leaseUntilMs: 20_000 }),
        ],
        hasMore: false,
      },
    ]);
    const durations: Record<string, number> = { m1: 5_000, m2: 500, m3: 1_000, m4: 1_000, m5: 500 };
    const started: Array<[string, number]> = [];
    const ended = new Map<string, number>();
    let current = 0;
    let peak = 0;
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        concurrency: 2,
        handler: async (e) => {
          started.push([e.id, clock.now()]);
          current += 1;
          peak = Math.max(peak, current);
          await clock.sleep(durations[e.id]);
          current -= 1;
          ended.set(e.id, clock.now());
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, processed: 5 });
    assert.equal(peak, 2);
    assert.deepEqual(started, [
      ['m1', 0],
      ['m3', 0],
      ['m4', 1_000],
      ['m5', 2_000],
      ['m2', 5_000],
    ]);
    assert.ok(ended.get('m1')! <= 5_000);
    assert.equal(clock.now(), 5_500);
  }
  // Sub-case B: same id across different keys waits; earlier unstarted d2 also holds back d3 on k2.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('same', { receipt: 'r-same-1', orderingKey: 'k1', leaseUntilMs: 20_000 }),
          makeDelivery('same', { receipt: 'r-same-2', orderingKey: 'k2', leaseUntilMs: 20_000 }),
          makeDelivery('other', { receipt: 'r-other-1', orderingKey: 'k2', leaseUntilMs: 20_000 }),
          makeDelivery('free', { receipt: 'r-free-1', orderingKey: null, leaseUntilMs: 20_000 }),
        ],
        hasMore: false,
      },
    ]);
    const started: Array<[string, number]> = [];
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        concurrency: 3,
        handler: async (e) => {
          started.push([e.id, clock.now()]);
          if (e.id === 'same') await clock.sleep(2_000);
          else await clock.sleep(100);
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, processed: 3, duplicates: 1 });
    assert.deepEqual(started, [
      ['same', 0],
      ['free', 0],
      ['other', 2_000],
    ]);
  }
  // Sub-case C: same id with null key runs second delivery only after first fails.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('dup', { receipt: 'r-1', orderingKey: null, attempt: 1, leaseUntilMs: 20_000 }),
          makeDelivery('dup', { receipt: 'r-2', orderingKey: null, attempt: 2, leaseUntilMs: 20_000 }),
        ],
        hasMore: false,
      },
    ]);
    const starts: Array<[number, number]> = [];
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        concurrency: 2,
        handler: async (e) => {
          starts.push([e.attempt, clock.now()]);
          if (e.attempt === 1) {
            await clock.sleep(1_000);
            throw new Error('boom');
          }
          await clock.sleep(100);
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, retried: 1, processed: 1 });
    assert.deepEqual(starts, [
      [1, 0],
      [2, 1_000],
    ]);
  }
  // Sub-case D: later delivery on same key waits until deadLetter finishes before deciding.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('p1', { orderingKey: 'k1', leaseUntilMs: 20_000 }),
          makeDelivery('p2', { orderingKey: 'k1', leaseUntilMs: 20_000 }),
        ],
        hasMore: false,
      },
    ]);
    broker.forceExpireReceipt.add('r-p1-1');
    broker.hook = async (req) => {
      if (req.op === 'deadLetter') await clock.sleep(500);
    };
    const handled: string[] = [];
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        concurrency: 2,
        handler: (e) => {
          handled.push(e.id);
          if (e.id === 'p1') throw new PermanentError('nope');
        },
      }),
    );
    assert.deepEqual(handled, ['p1']);
    assert.deepEqual(summary, { ...ZERO, expired: 1, deferred: 1 });
  }
});

test('shuts down gracefully on AbortSignal while keeping running leases alive and releasing unstarted ones', async () => {
  // Sub-case A: already aborted before starting.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [{ messages: [makeDelivery('m1')], hasMore: true }]);
    const ac = new AbortController();
    ac.abort();
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        signal: ac.signal,
        handler: () => {
          throw new Error('must not run');
        },
      }),
    );
    assert.deepEqual(summary, ZERO);
    assert.equal(broker.log.length, 0);
  }
  // Sub-case B: aborted while pull is waiting on a 503 retry sleep.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, []);
    const ac = new AbortController();
    broker.hook = () => ({ status: 503 });
    let pendingAfter = -1;
    let finishedAt = -1;
    const summary = await clock.run(async () => {
      void clock.sleep(300).then(() => ac.abort());
      const res = await consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        signal: ac.signal,
        handler: () => {},
      });
      pendingAfter = clock.pending();
      finishedAt = clock.now();
      return res;
    });
    assert.deepEqual(summary, ZERO);
    assert.equal(broker.log.length, 1);
    assert.equal(finishedAt, 300);
    assert.equal(pendingAfter, 0);
  }
  // Sub-case C: aborted while an extend is in flight; unstarted (including inbox dup) are nacked
  // immediately after extend finishes using rotated receipts, without pulling again.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('m1', { orderingKey: 'k1', leaseUntilMs: 10_000, maxLeaseUntilMs: 30_000 }),
          makeDelivery('m2-dup', { orderingKey: 'k2', leaseUntilMs: 10_000, maxLeaseUntilMs: 30_000 }),
          makeDelivery('m3', { orderingKey: 'k3', leaseUntilMs: 10_000, maxLeaseUntilMs: 30_000 }),
        ],
        hasMore: true,
      },
      { messages: [makeDelivery('m4')], hasMore: false },
    ]);
    const origTransport = broker.transport;
    broker.transport = async (req) => {
      const res = await origTransport(req);
      if (req.op === 'extend') await clock.sleep(1_000); // reply arrives at t = 9_000
      return res;
    };
    const ac = new AbortController();
    const inbox = new MemoryInbox(['m2-dup']);
    const handled: string[] = [];
    let pendingAfter = -1;
    const summary = await clock.run(async () => {
      void clock.sleep(8_500).then(() => ac.abort());
      const res = await consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox,
        clock,
        renewBeforeMs: 2_000,
        extendBySeconds: 10,
        signal: ac.signal,
        handler: async (e) => {
          handled.push(e.id);
          await clock.sleep(12_000);
        },
      });
      pendingAfter = clock.pending();
      return res;
    });
    assert.deepEqual(handled, ['m1']);
    assert.equal(broker.pullRequests.length, 1);
    assert.deepEqual(summary, { ...ZERO, processed: 1, deferred: 2 });
    assert.equal(broker.nacked.length, 2);
    for (const n of broker.nacked) {
      assert.equal(n.delaySeconds, 0);
      assert.equal(n.at, 9_000);
      assert.notEqual(n.receipt, `r-${n.id}-1`);
    }
    assert.equal(pendingAfter, 0);
  }
  // Sub-case D: aborted at t = 1_000 while m1 runs 0..15_000; m2 released at 1_000, only m1 extended.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('m1', { leaseUntilMs: 10_000, maxLeaseUntilMs: 30_000 }),
          makeDelivery('m2', { leaseUntilMs: 10_000, maxLeaseUntilMs: 30_000 }),
        ],
        hasMore: false,
      },
    ]);
    const ac = new AbortController();
    const summary = await clock.run(async () => {
      void clock.sleep(1_000).then(() => ac.abort());
      return consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 2_000,
        extendBySeconds: 10,
        signal: ac.signal,
        handler: async () => {
          await clock.sleep(15_000);
        },
      });
    });
    assert.deepEqual(summary, { ...ZERO, processed: 1, deferred: 1 });
    assert.deepEqual(
      broker.nacked.map((n) => [n.id, n.delaySeconds, n.at]),
      [['m2', 0, 1_000]],
    );
    const extended = broker.log.flatMap((e) => (e.req.op === 'extend' ? e.req.receipts : []));
    assert.deepEqual(extended, ['r-m1-1']);
  }
  // Sub-case E: aborted while pull transport itself is in flight.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      { messages: [makeDelivery('m1'), makeDelivery('m2')], hasMore: true },
    ]);
    const ac = new AbortController();
    const origTransport = broker.transport;
    broker.transport = async (req) => {
      if (req.op === 'pull') {
        await clock.sleep(100);
        ac.abort();
      }
      return origTransport(req);
    };
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        signal: ac.signal,
        handler: () => {
          throw new Error('must not run');
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, deferred: 2 });
    assert.equal(broker.pullRequests.length, 1);
  }
  // Sub-case F: aborted while an ack is buffered and an unstarted delivery is already expired;
  // waiting ack is flushed before nacking live unstarted delivery, expired unstarted is skipped.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('m1', { leaseUntilMs: 20_000, maxLeaseUntilMs: 40_000 }),
          makeDelivery('m2', { leaseUntilMs: 20_000, maxLeaseUntilMs: 40_000 }),
          makeDelivery('m3-exp', { leaseUntilMs: 500, maxLeaseUntilMs: 500 }),
          makeDelivery('m4-live', { leaseUntilMs: 20_000, maxLeaseUntilMs: 40_000 }),
        ],
        hasMore: false,
      },
    ]);
    let m1AckDoneAt = -1;
    const origTransport = broker.transport;
    broker.transport = async (req) => {
      const res = await origTransport(req);
      if (req.op === 'ack' && req.receipts.includes('r-m1-1')) {
        await clock.sleep(50);
        m1AckDoneAt = clock.now();
      }
      return res;
    };
    const ac = new AbortController();
    const handled: string[] = [];
    let pendingAfter = -1;
    const summary = await clock.run(async () => {
      void clock.sleep(1_000).then(() => ac.abort());
      const res = await consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 2_000,
        signal: ac.signal,
        handler: async (e) => {
          handled.push(e.id);
          if (e.id === 'm2') await clock.sleep(5_000);
        },
      });
      pendingAfter = clock.pending();
      return res;
    });
    assert.deepEqual(handled, ['m1', 'm2']);
    assert.deepEqual(summary, { ...ZERO, processed: 2, deferred: 1, expired: 1 });
    assert.equal(pendingAfter, 0);
    const m1AckIdx = broker.log.findIndex(
      (e) => e.req.op === 'ack' && e.req.receipts.includes('r-m1-1'),
    );
    const m4NackIdx = broker.log.findIndex(
      (e) => e.req.op === 'nack' && e.req.items.some((i) => i.receipt === 'r-m4-live-1'),
    );
    assert.ok(m1AckIdx >= 0 && m4NackIdx >= 0 && m1AckIdx < m4NackIdx);
    assert.equal(m1AckDoneAt, 1_050);
    assert.deepEqual(
      broker.nacked.map((n) => [n.id, n.delaySeconds, n.at]),
      [['m4-live', 0, 1_050]],
    );
    const touchedExp = broker.log.some((entry) => {
      if (entry.req.op === 'ack' || entry.req.op === 'extend') {
        return entry.req.receipts.includes('r-m3-exp-1');
      }
      if (entry.req.op === 'nack') return entry.req.items.some((i) => i.receipt === 'r-m3-exp-1');
      if (entry.req.op === 'deadLetter') return entry.req.receipt === 'r-m3-exp-1';
      return false;
    });
    assert.equal(touchedExp, false);
  }
});

test('extends leases while ack retries, skips already-capped leases, waits for extend on duplicates, and preserves inbox on fatal error', async () => {
  // Sub-case A: retrying ack (or nack) at 7_900 and 8_900 (succeeds at 9_900) must not delay
  // extending m7 at 8_000. Six fast deliveries overflow MAX_ACK_BATCH/MAX_NACK_BATCH = 5 at 7_900
  // under both allowed flush policies (flush-before-overflow and flush-when-full).
  for (const mode of ['ack', 'nack'] as const) {
    const clock = new VirtualClock();
    const messages = [
      ...Array.from({ length: 6 }, (_, i) =>
        makeDelivery(`m${i + 1}`, { leaseUntilMs: 15_000, maxLeaseUntilMs: 30_000 }),
      ),
      makeDelivery('m7', { leaseUntilMs: 9_500, maxLeaseUntilMs: 30_000 }),
    ];
    const broker = new FakeBroker(clock, [{ messages, hasMore: false }]);
    let flushTries = 0;
    broker.hook = (req) => {
      if (
        (mode === 'ack' && req.op === 'ack' && req.receipts.length === 5) ||
        (mode === 'nack' && req.op === 'nack' && req.items.length === 5)
      ) {
        flushTries += 1;
        if (flushTries <= 2) return { status: 503 };
      }
    };
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 1_500,
        extendBySeconds: 10,
        handler: async (e) => {
          if (e.id === 'm1') await clock.sleep(7_900);
          if (e.id === 'm7') {
            await clock.sleep(2_000);
            return;
          }
          if (mode === 'nack') throw new Error('retry');
        },
      }),
    );
    assert.deepEqual(
      summary,
      mode === 'ack' ? { ...ZERO, processed: 7 } : { ...ZERO, retried: 6, processed: 1 },
    );
    const firstFlush = broker.log.find((e) => e.op === mode);
    assert.ok(firstFlush);
    assert.equal(firstFlush.at, 7_900);
    const extendEvent = broker.log.find((e) => e.op === 'extend');
    assert.ok(extendEvent);
    assert.equal(extendEvent.at, 8_000);
  }
  // Sub-case B: delivery arriving already capped (leaseUntilMs >= maxLeaseUntilMs) is never extended.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [makeDelivery('cap', { leaseUntilMs: 10_000, maxLeaseUntilMs: 10_000 })],
        hasMore: false,
      },
    ]);
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 2_000,
        handler: async () => {
          await clock.sleep(9_000);
        },
      }),
    );
    assert.deepEqual(summary, { ...ZERO, processed: 1 });
    assert.equal(broker.extendBatchSizes.length, 0);
  }
  // Sub-case C: background extend throws RelayAuthError after handler succeeds -> inbox still recorded, no leaked timers.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [makeDelivery('m1', { leaseUntilMs: 10_000, maxLeaseUntilMs: 30_000 })],
        hasMore: false,
      },
    ]);
    broker.hook = async (req) => {
      if (req.op === 'extend') {
        await clock.sleep(500);
        return { status: 401 };
      }
    };
    const inbox = new MemoryInbox();
    let pendingAfter = -1;
    await assert.rejects(
      () =>
        clock.run(async () => {
          try {
            await consumeMessages({
              client: new RelayClient(broker.transport),
              subscription: 'orders',
              inbox,
              clock,
              renewBeforeMs: 2_000,
              handler: async () => {
                await clock.sleep(8_200);
              },
            });
          } finally {
            pendingAfter = clock.pending();
          }
        }),
      RelayAuthError,
    );
    assert.equal(inbox.has('m1'), true);
    assert.equal(pendingAfter, 0);
  }
  // Sub-case D1: reaching a duplicate while its own extend is in flight waits and uses rotated receipt.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('m1', { orderingKey: 'k1', leaseUntilMs: 20_000, maxLeaseUntilMs: 40_000 }),
          makeDelivery('dup', { orderingKey: 'k2', leaseUntilMs: 10_000, maxLeaseUntilMs: 40_000 }),
        ],
        hasMore: false,
      },
    ]);
    let dlFailedOnce = false;
    const origTransport = broker.transport;
    broker.transport = async (req) => {
      if (req.op === 'deadLetter' && req.receipt === 'r-m1-1' && !dlFailedOnce) {
        dlFailedOnce = true;
        return { status: 503 };
      }
      const res = await origTransport(req);
      if (req.op === 'extend') await clock.sleep(1_500); // reply at 9_500 after rotating at 8_000
      return res;
    };
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(['dup']),
        clock,
        renewBeforeMs: 2_000,
        extendBySeconds: 10,
        handler: async (e) => {
          if (e.id === 'm1') {
            await clock.sleep(7_500);
            throw new PermanentError('dead');
          }
        },
      }),
    );
    assert.equal(dlFailedOnce, true);
    assert.deepEqual(summary, { ...ZERO, deadLettered: 1, duplicates: 1 });
    const ackedReceipts = broker.log.flatMap((e) => (e.req.op === 'ack' ? e.req.receipts : []));
    assert.equal(ackedReceipts.includes('r-dup-1'), false);
    assert.equal(broker.acked.includes('dup'), true);
    const dupAckEvent = broker.log.find((e) => e.op === 'ack');
    assert.ok(dupAckEvent && dupAckEvent.at >= 9_500);
  }
  // Sub-case D2: reaching a blocked-key delivery while its own extend is in flight waits and uses rotated receipt.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('fail', { orderingKey: 'k1', leaseUntilMs: 20_000, maxLeaseUntilMs: 40_000 }),
          makeDelivery('m1', { orderingKey: 'k2', leaseUntilMs: 20_000, maxLeaseUntilMs: 40_000 }),
          makeDelivery('blk', { orderingKey: 'k1', leaseUntilMs: 10_000, maxLeaseUntilMs: 40_000 }),
        ],
        hasMore: false,
      },
    ]);
    let dlFailedOnce = false;
    const origTransport = broker.transport;
    broker.transport = async (req) => {
      if (req.op === 'deadLetter' && req.receipt === 'r-m1-1' && !dlFailedOnce) {
        dlFailedOnce = true;
        return { status: 503 };
      }
      const res = await origTransport(req);
      if (req.op === 'extend') await clock.sleep(1_500); // reply at 9_500 after rotating at 8_000
      return res;
    };
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 2_000,
        extendBySeconds: 10,
        handler: async (e) => {
          if (e.id === 'fail') throw new Error('block-k1');
          if (e.id === 'm1') {
            await clock.sleep(7_500);
            throw new PermanentError('dead');
          }
        },
      }),
    );
    assert.equal(dlFailedOnce, true);
    assert.deepEqual(summary, { ...ZERO, deadLettered: 1, retried: 1, deferred: 1 });
    const blkNack = broker.nacked.find((n) => n.id === 'blk');
    assert.ok(blkNack);
    assert.notEqual(blkNack.receipt, 'r-blk-1');
    assert.ok(blkNack.at >= 9_500);
  }
  // Sub-case D3: reaching a delivery past its old leaseUntilMs while its own extend is in flight
  // waits for the extend reply and processes the delivery instead of treating it as expired.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('m1', { orderingKey: 'k1', leaseUntilMs: 25_000, maxLeaseUntilMs: 50_000 }),
          makeDelivery('exp', { orderingKey: 'k2', leaseUntilMs: 10_000, maxLeaseUntilMs: 40_000 }),
        ],
        hasMore: false,
      },
    ]);
    let dlFailedOnce = false;
    const origTransport = broker.transport;
    broker.transport = async (req) => {
      if (req.op === 'deadLetter' && req.receipt === 'r-m1-1' && !dlFailedOnce) {
        dlFailedOnce = true;
        return { status: 429, retryAfterMs: 3_000 };
      }
      const res = await origTransport(req);
      // Extend starts at 8_000 (lease becomes 18_000 on broker), reply arrives at 11_000 (> 10_000).
      if (req.op === 'extend') await clock.sleep(3_000);
      return res;
    };
    const handled: string[] = [];
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 2_000,
        extendBySeconds: 10,
        handler: async (e) => {
          handled.push(e.id);
          // Throw at 7_500 (before extend starts at 8_000) so m1 enters deadLetter retry
          // 7_500..10_500 without waiting on a global extend lock; exp is picked up at 10_500.
          if (e.id === 'm1') {
            await clock.sleep(7_500);
            throw new PermanentError('dead');
          }
        },
      }),
    );
    assert.equal(dlFailedOnce, true);
    assert.equal(broker.log.find((e) => e.op === 'extend')?.at, 8_000);
    assert.equal(broker.deadLettered[0]?.at, 10_500);
    assert.deepEqual(handled, ['m1', 'exp']);
    assert.deepEqual(summary, { ...ZERO, deadLettered: 1, processed: 1 });
    assert.deepEqual(broker.extendBatchSizes, [1]);
    const ackedReceipts = broker.log.flatMap((e) => (e.req.op === 'ack' ? e.req.receipts : []));
    assert.equal(ackedReceipts.includes('r-exp-1'), false);
    assert.equal(broker.acked.includes('exp'), true);
  }
  // Sub-case D4: reaching an invalid-payload delivery while its own extend is in flight waits and
  // calls deadLetter with the rotated receipt.
  {
    const clock = new VirtualClock();
    const broker = new FakeBroker(clock, [
      {
        messages: [
          makeDelivery('m1', { orderingKey: 'k1', leaseUntilMs: 20_000, maxLeaseUntilMs: 40_000 }),
          makeDelivery('bad', {
            orderingKey: 'k2',
            payload: Buffer.from('{bad', 'utf8'),
            leaseUntilMs: 10_000,
            maxLeaseUntilMs: 40_000,
          }),
        ],
        hasMore: false,
      },
    ]);
    let dlFailedOnce = false;
    const origTransport = broker.transport;
    broker.transport = async (req) => {
      if (req.op === 'deadLetter' && req.receipt === 'r-m1-1' && !dlFailedOnce) {
        dlFailedOnce = true;
        return { status: 503 };
      }
      const res = await origTransport(req);
      if (req.op === 'extend') await clock.sleep(1_500); // reply at 9_500 after rotating at 8_000
      return res;
    };
    const summary = await clock.run(() =>
      consumeMessages({
        client: new RelayClient(broker.transport),
        subscription: 'orders',
        inbox: new MemoryInbox(),
        clock,
        renewBeforeMs: 2_000,
        extendBySeconds: 10,
        handler: async (e) => {
          if (e.id === 'm1') {
            await clock.sleep(7_500);
            throw new PermanentError('dead');
          }
        },
      }),
    );
    assert.equal(dlFailedOnce, true);
    assert.deepEqual(summary, { ...ZERO, deadLettered: 2 });
    const badDl = broker.deadLettered.find((d) => d.id === 'bad');
    assert.ok(badDl);
    assert.equal(badDl.reason, 'invalid payload');
    assert.notEqual(badDl.receipt, 'r-bad-1');
    assert.ok(badDl.at >= 9_500);
    const sentBadOld = broker.log.some(
      (e) => e.req.op === 'deadLetter' && e.req.receipt === 'r-bad-1',
    );
    assert.equal(sentBadOld, false);
  }
});
