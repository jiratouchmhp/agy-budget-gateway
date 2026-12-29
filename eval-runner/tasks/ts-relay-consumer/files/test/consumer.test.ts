import assert from 'node:assert/strict';
import test from 'node:test';
import { RelayClient } from '../sdk/relaykit/index.ts';
import type { Delivery, TransportRequest } from '../sdk/relaykit/index.ts';
import { consumeMessages, MemoryInbox } from '../src/index.ts';
import type { Clock, MessageEvent } from '../src/index.ts';

function createClock(startMs = 0): Clock & { stop(): void } {
  let now = startMs;
  let seq = 0;
  let scheduled = false;
  let stopped = false;
  const timers = new Map<number, { due: number; seq: number; fn: () => void }>();

  const kick = () => {
    if (scheduled || stopped || timers.size === 0) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (stopped || timers.size === 0) return;
      let nextId = -1;
      let next: { due: number; seq: number; fn: () => void } | undefined;
      for (const [id, entry] of timers) {
        if (!next || entry.due < next.due || (entry.due === next.due && entry.seq < next.seq)) {
          next = entry;
          nextId = id;
        }
      }
      if (!next) return;
      timers.delete(nextId);
      if (next.due > now) now = next.due;
      try {
        next.fn();
      } finally {
        kick();
      }
    });
  };

  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { due: now + Math.max(0, ms), seq: id, fn });
      kick();
      return id;
    },
    clearTimeout(handle) {
      if (typeof handle === 'number') timers.delete(handle);
    },
    stop() {
      stopped = true;
      timers.clear();
    },
  };
}

function makeDelivery(id: string, body: unknown, receipt = `r-${id}`): Delivery {
  return {
    id,
    receipt,
    orderingKey: null,
    attempt: 1,
    payload: Buffer.from(JSON.stringify(body), 'utf8'),
    attributes: { source: 'billing' },
    leaseUntilMs: 10_000,
    maxLeaseUntilMs: 30_000,
  };
}

test('processes one message and acknowledges it', async () => {
  const clock = createClock();
  const requests: TransportRequest[] = [];
  const handled: MessageEvent[] = [];
  const inbox = new MemoryInbox();
  const client = new RelayClient((req) => {
    requests.push(req);
    if (req.op === 'pull') {
      return { status: 200, body: { messages: [makeDelivery('m1', { total: 42 })], hasMore: false } };
    }
    if (req.op === 'ack') {
      return { status: 200, body: { items: req.receipts.map((receipt) => ({ receipt, status: 'acked' })) } };
    }
    throw new Error(`unexpected op: ${req.op}`);
  });

  try {
    const summary = await consumeMessages({
      client,
      subscription: 'orders',
      inbox,
      clock,
      handler: (event) => {
        handled.push(event);
      },
    });
    assert.deepEqual(summary, {
      processed: 1,
      duplicates: 0,
      retried: 0,
      deferred: 0,
      deadLettered: 0,
      expired: 0,
    });
    assert.equal(handled.length, 1);
    assert.deepEqual(handled[0].payload, { total: 42 });
    assert.equal(inbox.has('m1'), true);
    assert.deepEqual(
      requests.filter((r) => r.op === 'ack').flatMap((r) => (r.op === 'ack' ? r.receipts : [])),
      ['r-m1'],
    );
  } finally {
    clock.stop();
  }
});

test('skips a duplicate already in the inbox and still acknowledges it', async () => {
  const clock = createClock();
  const acked: string[] = [];
  const handled: string[] = [];
  const inbox = new MemoryInbox(['m1']);
  const client = new RelayClient((req) => {
    if (req.op === 'pull') {
      return { status: 200, body: { messages: [makeDelivery('m1', { total: 42 })], hasMore: false } };
    }
    if (req.op === 'ack') {
      acked.push(...req.receipts);
      return { status: 200, body: { items: req.receipts.map((receipt) => ({ receipt, status: 'acked' })) } };
    }
    throw new Error(`unexpected op: ${req.op}`);
  });

  try {
    const summary = await consumeMessages({
      client,
      subscription: 'orders',
      inbox,
      clock,
      handler: (event) => {
        handled.push(event.id);
      },
    });
    assert.deepEqual(summary, {
      processed: 0,
      duplicates: 1,
      retried: 0,
      deferred: 0,
      deadLettered: 0,
      expired: 0,
    });
    assert.deepEqual(handled, []);
    assert.deepEqual(acked, ['r-m1']);
  } finally {
    clock.stop();
  }
});
