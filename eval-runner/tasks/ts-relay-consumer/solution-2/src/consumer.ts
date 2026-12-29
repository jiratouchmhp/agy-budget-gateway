import {
  MAX_ACK_BATCH,
  MAX_BATCH_BYTES,
  MAX_DEAD_LETTER_REASON_BYTES,
  MAX_EXTEND_BATCH,
  MAX_EXTEND_SECONDS,
  MAX_NACK_BATCH,
  MAX_NACK_DELAY_SECONDS,
  MAX_PULL,
  MIN_EXTEND_SECONDS,
  NACK_ITEM_EXTRA_BYTES,
  RECEIPT_OVERHEAD_BYTES,
  RateLimitedError,
  RelayUnavailableError,
} from '../sdk/relaykit/index.ts';
import type {
  AckItemResult,
  Delivery,
  ExtendItemResult,
  NackItem,
  NackItemResult,
} from '../sdk/relaykit/index.ts';
import { PermanentError } from './errors.ts';
import type { ConsumeOptions, MessageEvent, Summary } from './types.ts';

interface DeliveryState {
  readonly id: string;
  receipt: string;
  readonly orderingKey: string | null;
  readonly attempt: number;
  readonly payloadBytes: Uint8Array;
  readonly attributes: Record<string, string>;
  leaseUntilMs: number;
  readonly maxLeaseUntilMs: number;
  state: 'unstarted' | 'in_progress' | 'done';
  expired: boolean;
  extendDisabled: boolean;
  finalizing: boolean;
  nextExtendAtMs: number;
  inFlightExtend: Promise<void> | null;
}

interface AckQueueEntry {
  readonly entry: DeliveryState;
  readonly receipt: string;
  readonly reason: 'processed' | 'duplicate';
}

interface NackQueueEntry {
  readonly entry: DeliveryState;
  readonly receipt: string;
  readonly delaySeconds: number;
  readonly reason: 'retried' | 'deferred';
}

function isTransientError(error: unknown): error is RelayUnavailableError | RateLimitedError {
  return error instanceof RelayUnavailableError || error instanceof RateLimitedError;
}

function receiptItemBytes(receipt: string): number {
  return RECEIPT_OVERHEAD_BYTES + Buffer.byteLength(receipt, 'utf8');
}

function nackItemBytes(receipt: string): number {
  return RECEIPT_OVERHEAD_BYTES + NACK_ITEM_EXTRA_BYTES + Buffer.byteLength(receipt, 'utf8');
}

function decodeJsonPayload(bytes: Uint8Array): unknown {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return JSON.parse(text);
}

function truncateUtf8ByCodePoints(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  let byteLength = 0;
  let result = '';
  for (const codePoint of text) {
    const cpBytes = Buffer.byteLength(codePoint, 'utf8');
    if (byteLength + cpBytes > maxBytes) {
      break;
    }
    result += codePoint;
    byteLength += cpBytes;
  }
  return result;
}

function buildDeadLetterReason(error: unknown, isPermanent: boolean): string {
  let raw: string;
  if (isPermanent) {
    raw = error instanceof Error && error.message.length > 0 ? error.message : 'permanent error';
  } else if (error instanceof Error) {
    raw = error.message.length > 0 ? error.message : 'max attempts reached';
  } else {
    try {
      const text = String(error);
      raw = text.length > 0 ? text : 'max attempts reached';
    } catch {
      raw = 'max attempts reached';
    }
  }
  return truncateUtf8ByCodePoints(raw, MAX_DEAD_LETTER_REASON_BYTES);
}

export async function consumeMessages(options: ConsumeOptions): Promise<Summary> {
  const {
    client,
    subscription,
    inbox,
    handler,
    clock,
    maxMessages,
    signal,
  } = options;

  const maxAttempts = options.maxAttempts ?? 3;
  const renewBeforeMs = options.renewBeforeMs ?? 2000;
  const rawExtendSeconds = options.extendBySeconds ?? 10;
  const extendBySeconds = Math.min(
    MAX_EXTEND_SECONDS,
    Math.max(
      MIN_EXTEND_SECONDS,
      Number.isFinite(rawExtendSeconds) ? Math.trunc(rawExtendSeconds) : 10,
    ),
  );
  const baseRetryDelaySeconds = options.baseRetryDelaySeconds ?? 1;
  const maxRetryDelaySeconds = options.maxRetryDelaySeconds ?? 60;
  const maxRpcAttempts = Math.max(1, Math.trunc(options.maxRpcAttempts ?? 3));
  const concurrency = Math.max(1, Math.trunc(options.concurrency ?? 1));

  const summary: Summary = {
    processed: 0,
    duplicates: 0,
    retried: 0,
    deferred: 0,
    deadLettered: 0,
    expired: 0,
  };

  if (signal?.aborted || (maxMessages !== undefined && maxMessages <= 0)) {
    return summary;
  }

  const blockedKeys = new Set<string>();
  let fatalError: unknown = null;
  let hasFatalError = false;
  let closed = false;

  let waitingAckQueue: AckQueueEntry[] = [];
  let waitingAckBytes = 0;
  let ackChain: Promise<void> = Promise.resolve();

  let waitingNackQueue: NackQueueEntry[] = [];
  let waitingNackBytes = 0;
  let nackChain: Promise<void> = Promise.resolve();

  let batchStates: DeliveryState[] = [];
  let maintenanceTimer: unknown | null = null;
  const pendingSleepCancels = new Set<() => void>();

  function recordFatalError(err: unknown): void {
    if (!hasFatalError) {
      hasFatalError = true;
      fatalError = err;
      clearMaintenanceTimer();
    }
  }

  function clearMaintenanceTimer(): void {
    if (maintenanceTimer !== null) {
      clock.clearTimeout(maintenanceTimer);
      maintenanceTimer = null;
    }
  }

  function cancelAllTimers(): void {
    closed = true;
    clearMaintenanceTimer();
    for (const cancel of [...pendingSleepCancels]) {
      cancel();
    }
    pendingSleepCancels.clear();
  }

  function sleepMs(ms: number, abortSignal?: AbortSignal): Promise<boolean> {
    if (closed || abortSignal?.aborted) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let handle: unknown = null;

      const finish = (completed: boolean) => {
        if (settled) return;
        settled = true;
        pendingSleepCancels.delete(cancel);
        if (abortSignal) {
          abortSignal.removeEventListener('abort', onAbort);
        }
        resolve(completed);
      };

      const cancel = () => {
        if (handle !== null) {
          clock.clearTimeout(handle);
          handle = null;
        }
        finish(false);
      };

      const onAbort = () => {
        cancel();
      };

      pendingSleepCancels.add(cancel);
      if (abortSignal) {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
      handle = clock.setTimeout(() => {
        handle = null;
        finish(true);
      }, Math.max(0, ms));
    });
  }

  async function callWithRetry<T>(
    fn: () => Promise<T>,
    retryOptions?: { abortOnSignal?: boolean },
  ): Promise<{ ok: true; value: T } | { ok: false; aborted: true }> {
    for (let attempt = 1; attempt <= maxRpcAttempts; attempt += 1) {
      try {
        const value = await fn();
        return { ok: true, value };
      } catch (err) {
        if (!isTransientError(err)) {
          throw err;
        }
        if (retryOptions?.abortOnSignal && signal?.aborted) {
          return { ok: false, aborted: true };
        }
        if (attempt >= maxRpcAttempts) {
          throw err;
        }
        const delayMs = err instanceof RateLimitedError ? Math.max(0, err.retryAfterMs) : 1000;
        const completed = await sleepMs(delayMs, retryOptions?.abortOnSignal ? signal : undefined);
        if (!completed) {
          if (retryOptions?.abortOnSignal && signal?.aborted) {
            return { ok: false, aborted: true };
          }
          throw err;
        }
      }
    }
    throw new Error('unreachable');
  }

  function isExpired(entry: DeliveryState, now: number): boolean {
    return entry.expired || now >= entry.leaseUntilMs;
  }

  function markExpired(entry: DeliveryState): void {
    entry.expired = true;
    entry.extendDisabled = true;
  }

  function blockOrderingKey(key: string | null): void {
    if (key !== null) {
      blockedKeys.add(key);
    }
  }

  function isExtendEligible(entry: DeliveryState, now: number): boolean {
    if (entry.expired || entry.extendDisabled || entry.finalizing) return false;
    if (entry.inFlightExtend !== null) return false;
    if (entry.leaseUntilMs >= entry.maxLeaseUntilMs || now >= entry.leaseUntilMs) return false;
    if (entry.state === 'unstarted' && (signal?.aborted || hasFatalError)) return false;
    return true;
  }

  function hasDueAck(now: number): boolean {
    for (const item of waitingAckQueue) {
      if (item.entry.leaseUntilMs - now <= renewBeforeMs) {
        return true;
      }
    }
    return false;
  }

  function hasDueNack(now: number): boolean {
    for (const item of waitingNackQueue) {
      if (item.entry.leaseUntilMs - now <= renewBeforeMs) {
        return true;
      }
    }
    return false;
  }

  function hasDueMaintenance(now: number): boolean {
    if (hasDueAck(now) || hasDueNack(now)) {
      return true;
    }
    for (const entry of batchStates) {
      if (isExtendEligible(entry, now) && entry.nextExtendAtMs <= now) {
        return true;
      }
    }
    return false;
  }

  function nextMaintenanceDueAt(now: number): number {
    let earliest = Infinity;
    for (const item of waitingAckQueue) {
      const due = item.entry.leaseUntilMs - renewBeforeMs;
      if (due < earliest) earliest = due;
    }
    for (const item of waitingNackQueue) {
      const due = item.entry.leaseUntilMs - renewBeforeMs;
      if (due < earliest) earliest = due;
    }
    for (const entry of batchStates) {
      if (isExtendEligible(entry, now) && entry.nextExtendAtMs < earliest) {
        earliest = entry.nextExtendAtMs;
      }
    }
    return earliest;
  }

  function rescheduleMaintenanceTimer(): void {
    clearMaintenanceTimer();
    if (closed || hasFatalError) return;
    const now = clock.now();
    const dueAt = nextMaintenanceDueAt(now);
    if (!Number.isFinite(dueAt)) return;
    const delay = Math.max(0, dueAt - now);
    maintenanceTimer = clock.setTimeout(() => {
      maintenanceTimer = null;
      void runDueMaintenance();
    }, delay);
  }

  async function sendAckBatch(batch: AckQueueEntry[]): Promise<void> {
    const now = clock.now();
    const live: AckQueueEntry[] = [];
    for (const item of batch) {
      if (isExpired(item.entry, now)) {
        markExpired(item.entry);
        if (item.reason === 'processed') {
          summary.expired += 1;
          blockOrderingKey(item.entry.orderingKey);
        }
      } else {
        live.push(item);
      }
    }
    if (live.length === 0) return;

    const res = await callWithRetry(() =>
      client.ack(
        subscription,
        live.map((i) => i.receipt),
      ),
    );
    if (!res.ok) return;

    const byReceipt = new Map<string, AckItemResult>();
    for (const item of res.value.items) {
      byReceipt.set(item.receipt, item);
    }
    for (const item of live) {
      const reply = byReceipt.get(item.receipt);
      if (reply?.status === 'acked') {
        if (item.reason === 'processed') {
          summary.processed += 1;
        }
      } else {
        markExpired(item.entry);
        if (item.reason === 'processed') {
          summary.expired += 1;
          blockOrderingKey(item.entry.orderingKey);
        }
      }
    }
  }

  async function sendNackBatch(batch: NackQueueEntry[]): Promise<void> {
    const now = clock.now();
    const live: NackQueueEntry[] = [];
    for (const item of batch) {
      if (isExpired(item.entry, now)) {
        markExpired(item.entry);
        summary.expired += 1;
        blockOrderingKey(item.entry.orderingKey);
      } else {
        live.push(item);
      }
    }
    if (live.length === 0) return;

    const items: NackItem[] = live.map((i) => ({
      receipt: i.receipt,
      delaySeconds: i.delaySeconds,
    }));
    const res = await callWithRetry(() => client.nack(subscription, items));
    if (!res.ok) return;

    const byReceipt = new Map<string, NackItemResult>();
    for (const item of res.value.items) {
      byReceipt.set(item.receipt, item);
    }
    for (const item of live) {
      const reply = byReceipt.get(item.receipt);
      if (reply?.status === 'nacked') {
        if (item.reason === 'retried') {
          summary.retried += 1;
        } else {
          summary.deferred += 1;
        }
      } else {
        markExpired(item.entry);
        summary.expired += 1;
        blockOrderingKey(item.entry.orderingKey);
      }
    }
  }

  function flushAckQueue(): void {
    if (waitingAckQueue.length === 0) return;
    const batch = waitingAckQueue;
    waitingAckQueue = [];
    waitingAckBytes = 0;
    rescheduleMaintenanceTimer();

    const prevAck = ackChain;
    ackChain = (async () => {
      await prevAck;
      if (hasFatalError) return;
      await sendAckBatch(batch);
    })().catch((err) => {
      recordFatalError(err);
    });
  }

  function flushNackQueue(): void {
    if (waitingNackQueue.length === 0) return;
    if (waitingAckQueue.length > 0) {
      flushAckQueue();
    }
    const batch = waitingNackQueue;
    waitingNackQueue = [];
    waitingNackBytes = 0;
    rescheduleMaintenanceTimer();

    const prevAck = ackChain;
    const prevNack = nackChain;
    nackChain = (async () => {
      await prevAck;
      await prevNack;
      if (hasFatalError) return;
      await sendNackBatch(batch);
    })().catch((err) => {
      recordFatalError(err);
    });
  }

  function enqueueAck(entry: DeliveryState, reason: 'processed' | 'duplicate'): void {
    const itemBytes = receiptItemBytes(entry.receipt);
    if (
      waitingAckQueue.length > 0 &&
      (waitingAckQueue.length + 1 > MAX_ACK_BATCH || waitingAckBytes + itemBytes > MAX_BATCH_BYTES)
    ) {
      flushAckQueue();
    }
    waitingAckQueue.push({ entry, receipt: entry.receipt, reason });
    waitingAckBytes += itemBytes;

    if (
      waitingAckQueue.length === MAX_ACK_BATCH ||
      waitingAckBytes >= MAX_BATCH_BYTES ||
      hasDueAck(clock.now())
    ) {
      flushAckQueue();
    } else {
      rescheduleMaintenanceTimer();
    }
  }

  function enqueueNack(
    entry: DeliveryState,
    delaySeconds: number,
    reason: 'retried' | 'deferred',
  ): void {
    const itemBytes = nackItemBytes(entry.receipt);
    if (
      waitingNackQueue.length > 0 &&
      (waitingNackQueue.length + 1 > MAX_NACK_BATCH ||
        waitingNackBytes + itemBytes > MAX_BATCH_BYTES)
    ) {
      flushNackQueue();
    }
    waitingNackQueue.push({ entry, receipt: entry.receipt, delaySeconds, reason });
    waitingNackBytes += itemBytes;

    if (
      waitingNackQueue.length === MAX_NACK_BATCH ||
      waitingNackBytes >= MAX_BATCH_BYTES ||
      hasDueNack(clock.now())
    ) {
      flushNackQueue();
    } else {
      rescheduleMaintenanceTimer();
    }
  }

  function extendDueDeliveries(now: number): Promise<void>[] {
    const due: DeliveryState[] = [];
    for (const entry of batchStates) {
      if (isExtendEligible(entry, now) && entry.nextExtendAtMs <= now) {
        due.push(entry);
      }
    }
    if (due.length === 0) return [];

    const batches: DeliveryState[][] = [];
    let currentBatch: DeliveryState[] = [];
    let currentBytes = 0;

    for (const entry of due) {
      const itemBytes = receiptItemBytes(entry.receipt);
      if (
        currentBatch.length > 0 &&
        (currentBatch.length + 1 > MAX_EXTEND_BATCH || currentBytes + itemBytes > MAX_BATCH_BYTES)
      ) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBytes = 0;
      }
      currentBatch.push(entry);
      currentBytes += itemBytes;
      if (currentBatch.length === MAX_EXTEND_BATCH || currentBytes >= MAX_BATCH_BYTES) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBytes = 0;
      }
    }
    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    const tasks: Promise<void>[] = [];
    for (const entries of batches) {
      const receipts = entries.map((e) => e.receipt);
      const sentMap = new Map<string, DeliveryState>(entries.map((e) => [e.receipt, e]));

      const extendPromise = (async () => {
        try {
          const res = await callWithRetry(() =>
            client.extend(subscription, receipts, extendBySeconds),
          );
          if (!res.ok) return;

          const byReceipt = new Map<string, ExtendItemResult>();
          for (const item of res.value.items) {
            byReceipt.set(item.receipt, item);
          }

          const afterNow = clock.now();
          for (const [sentReceipt, entry] of sentMap) {
            const reply = byReceipt.get(sentReceipt);
            if (!reply || reply.status === 'expired' || reply.status === 'not_found') {
              markExpired(entry);
              continue;
            }
            if (reply.status === 'capped') {
              if (reply.leaseUntilMs !== undefined) {
                entry.leaseUntilMs = reply.leaseUntilMs;
              }
              entry.extendDisabled = true;
              continue;
            }
            // status === 'extended'
            if (reply.nextReceipt !== undefined) {
              entry.receipt = reply.nextReceipt;
            }
            if (reply.leaseUntilMs !== undefined) {
              entry.leaseUntilMs = reply.leaseUntilMs;
            }
            if (entry.leaseUntilMs >= entry.maxLeaseUntilMs) {
              entry.extendDisabled = true;
            } else {
              const normalNext = entry.leaseUntilMs - renewBeforeMs;
              if (normalNext > afterNow) {
                entry.nextExtendAtMs = normalNext;
              } else if (entry.leaseUntilMs > afterNow) {
                entry.nextExtendAtMs =
                  afterNow + Math.max(1, Math.floor((entry.leaseUntilMs - afterNow) / 2));
              } else {
                entry.nextExtendAtMs = entry.leaseUntilMs;
              }
            }
          }
        } catch (err) {
          for (const entry of sentMap.values()) {
            entry.extendDisabled = true;
          }
          if (!isTransientError(err)) {
            recordFatalError(err);
          }
        } finally {
          for (const entry of sentMap.values()) {
            entry.inFlightExtend = null;
          }
          rescheduleMaintenanceTimer();
        }
      })();

      for (const entry of entries) {
        entry.inFlightExtend = extendPromise;
      }
      tasks.push(extendPromise);
    }

    return tasks;
  }

  async function runDueMaintenance(): Promise<void> {
    if (closed || hasFatalError) return;
    const now = clock.now();
    const tasks: Promise<void>[] = [];

    if (hasDueAck(now)) {
      flushAckQueue();
      tasks.push(ackChain);
    }
    if (hasDueNack(now)) {
      flushNackQueue();
      tasks.push(nackChain);
    }
    tasks.push(...extendDueDeliveries(now));
    rescheduleMaintenanceTimer();

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  async function flushAcksAndWait(): Promise<void> {
    while (true) {
      if (waitingAckQueue.length > 0) {
        flushAckQueue();
      }
      const currentAck = ackChain;
      await currentAck;
      if (hasFatalError) throw fatalError;
      if (waitingAckQueue.length === 0 && ackChain === currentAck) {
        break;
      }
    }
  }

  async function flushAllAndWait(): Promise<void> {
    while (true) {
      if (waitingAckQueue.length > 0) {
        flushAckQueue();
      }
      if (waitingNackQueue.length > 0) {
        flushNackQueue();
      }
      const currentAck = ackChain;
      const currentNack = nackChain;
      await currentAck;
      await currentNack;
      if (hasFatalError) throw fatalError;
      if (
        waitingAckQueue.length === 0 &&
        waitingNackQueue.length === 0 &&
        ackChain === currentAck &&
        nackChain === currentNack
      ) {
        break;
      }
    }
  }

  async function deadLetterDelivery(entry: DeliveryState, reason: string): Promise<void> {
    const res = await callWithRetry(() =>
      client.deadLetter(subscription, entry.receipt, reason),
    );
    if (!res.ok) return;
    if (res.value.status === 'moved') {
      summary.deadLettered += 1;
    } else {
      markExpired(entry);
      summary.expired += 1;
      blockOrderingKey(entry.orderingKey);
    }
  }

  async function handleDelivery(entry: DeliveryState): Promise<void> {
    // 1. Duplicate check
    if (inbox.has(entry.id)) {
      entry.finalizing = true;
      rescheduleMaintenanceTimer();
      if (entry.inFlightExtend) {
        await entry.inFlightExtend;
      }
      summary.duplicates += 1;
      if (!isExpired(entry, clock.now())) {
        enqueueAck(entry, 'duplicate');
      } else {
        markExpired(entry);
      }
      entry.state = 'done';
      return;
    }

    // 2. Expired check (wait for any in-flight extend first)
    if (entry.inFlightExtend) {
      await entry.inFlightExtend;
    }
    if (isExpired(entry, clock.now())) {
      entry.finalizing = true;
      markExpired(entry);
      rescheduleMaintenanceTimer();
      summary.expired += 1;
      blockOrderingKey(entry.orderingKey);
      entry.state = 'done';
      return;
    }

    // 3. Blocked key check
    if (entry.orderingKey !== null && blockedKeys.has(entry.orderingKey)) {
      entry.finalizing = true;
      rescheduleMaintenanceTimer();
      if (entry.inFlightExtend) {
        await entry.inFlightExtend;
      }
      if (isExpired(entry, clock.now())) {
        markExpired(entry);
        summary.expired += 1;
      } else {
        enqueueNack(entry, 0, 'deferred');
      }
      entry.state = 'done';
      return;
    }

    // 4. Decode payload
    let decodedPayload: unknown;
    try {
      decodedPayload = decodeJsonPayload(entry.payloadBytes);
    } catch {
      entry.finalizing = true;
      rescheduleMaintenanceTimer();
      if (entry.inFlightExtend) {
        await entry.inFlightExtend;
      }
      await flushAcksAndWait();
      if (isExpired(entry, clock.now())) {
        markExpired(entry);
        summary.expired += 1;
        blockOrderingKey(entry.orderingKey);
      } else {
        await deadLetterDelivery(entry, 'invalid payload');
      }
      entry.state = 'done';
      return;
    }

    // 5. Run handler (flush/extend any due maintenance first and re-check expiry/blocked)
    if (hasDueMaintenance(clock.now())) {
      await runDueMaintenance();
    }
    if (hasFatalError) {
      throw fatalError;
    }
    if (entry.inFlightExtend) {
      await entry.inFlightExtend;
    }
    if (isExpired(entry, clock.now())) {
      entry.finalizing = true;
      markExpired(entry);
      rescheduleMaintenanceTimer();
      summary.expired += 1;
      blockOrderingKey(entry.orderingKey);
      entry.state = 'done';
      return;
    }
    if (entry.orderingKey !== null && blockedKeys.has(entry.orderingKey)) {
      entry.finalizing = true;
      rescheduleMaintenanceTimer();
      enqueueNack(entry, 0, 'deferred');
      entry.state = 'done';
      return;
    }

    const event: MessageEvent = {
      id: entry.id,
      orderingKey: entry.orderingKey,
      attempt: entry.attempt,
      payload: decodedPayload,
      attributes: { ...entry.attributes },
    };

    let handlerFailed = false;
    let handlerError: unknown = null;
    try {
      await handler(event);
    } catch (err) {
      handlerFailed = true;
      handlerError = err;
    }

    entry.finalizing = true;
    rescheduleMaintenanceTimer();
    if (entry.inFlightExtend) {
      await entry.inFlightExtend;
    }

    if (!handlerFailed) {
      inbox.markProcessed(entry.id);
      if (hasFatalError) {
        throw fatalError;
      }
      if (isExpired(entry, clock.now())) {
        markExpired(entry);
        summary.expired += 1;
        blockOrderingKey(entry.orderingKey);
      } else {
        enqueueAck(entry, 'processed');
      }
      entry.state = 'done';
      return;
    }

    if (hasFatalError) {
      throw fatalError;
    }
    if (isExpired(entry, clock.now())) {
      markExpired(entry);
      summary.expired += 1;
      blockOrderingKey(entry.orderingKey);
      entry.state = 'done';
      return;
    }

    const isPermanent = handlerError instanceof PermanentError;
    if (isPermanent || entry.attempt >= maxAttempts) {
      await flushAcksAndWait();
      if (isExpired(entry, clock.now())) {
        markExpired(entry);
        summary.expired += 1;
        blockOrderingKey(entry.orderingKey);
      } else {
        await deadLetterDelivery(entry, buildDeadLetterReason(handlerError, isPermanent));
      }
      entry.state = 'done';
      return;
    }

    const rawDelay = baseRetryDelaySeconds * 2 ** (entry.attempt - 1);
    const delaySeconds = Math.max(
      0,
      Math.min(MAX_NACK_DELAY_SECONDS, Math.trunc(maxRetryDelaySeconds), Math.trunc(rawDelay)),
    );
    blockOrderingKey(entry.orderingKey);
    enqueueNack(entry, delaySeconds, 'retried');
    entry.state = 'done';
  }

  function isReady(index: number): boolean {
    const candidate = batchStates[index];
    if (candidate.state !== 'unstarted') return false;
    for (let j = 0; j < index; j += 1) {
      const earlier = batchStates[j];
      if (earlier.state === 'unstarted' || earlier.state === 'in_progress') {
        if (earlier.id === candidate.id) return false;
        if (candidate.orderingKey !== null && earlier.orderingKey === candidate.orderingKey) {
          return false;
        }
      }
    }
    return true;
  }

  async function processBatch(deliveries: Delivery[]): Promise<void> {
    batchStates = deliveries.map((d) => ({
      id: d.id,
      receipt: d.receipt,
      orderingKey: d.orderingKey,
      attempt: d.attempt,
      payloadBytes: d.payload,
      attributes: d.attributes,
      leaseUntilMs: d.leaseUntilMs,
      maxLeaseUntilMs: d.maxLeaseUntilMs,
      state: 'unstarted',
      expired: false,
      extendDisabled: d.leaseUntilMs >= d.maxLeaseUntilMs,
      finalizing: false,
      nextExtendAtMs: d.leaseUntilMs - renewBeforeMs,
      inFlightExtend: null,
    }));

    const activeWorkers = new Set<Promise<void>>();
    let releasePromise: Promise<void> | null = null;
    let schedulerWake: (() => void) | null = null;

    const notifyScheduler = () => {
      if (schedulerWake) {
        const wake = schedulerWake;
        schedulerWake = null;
        wake();
      }
    };

    const waitForScheduler = () =>
      new Promise<void>((resolve) => {
        schedulerWake = resolve;
      });

    const startReleaseUnstarted = () => {
      if (releasePromise !== null) return;
      const unstarted: DeliveryState[] = [];
      for (const entry of batchStates) {
        if (entry.state === 'unstarted') {
          entry.state = 'done';
          entry.finalizing = true;
          unstarted.push(entry);
        }
      }
      rescheduleMaintenanceTimer();
      releasePromise = (async () => {
        for (const entry of unstarted) {
          if (entry.inFlightExtend) {
            await entry.inFlightExtend;
          }
          if (isExpired(entry, clock.now())) {
            markExpired(entry);
            summary.expired += 1;
            blockOrderingKey(entry.orderingKey);
          } else {
            enqueueNack(entry, 0, 'deferred');
          }
        }
        if (waitingAckQueue.length > 0) flushAckQueue();
        if (waitingNackQueue.length > 0) flushNackQueue();
      })()
        .catch((err) => {
          recordFatalError(err);
        })
        .finally(() => {
          notifyScheduler();
        });
    };

    const onAbort = () => {
      startReleaseUnstarted();
      notifyScheduler();
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      rescheduleMaintenanceTimer();

      if (signal?.aborted) {
        startReleaseUnstarted();
      }

      while (true) {
        if (!signal?.aborted && !hasFatalError) {
          while (activeWorkers.size < concurrency) {
            let nextIndex = -1;
            for (let i = 0; i < batchStates.length; i += 1) {
              if (isReady(i)) {
                nextIndex = i;
                break;
              }
            }
            if (nextIndex === -1) break;

            const entry = batchStates[nextIndex];
            entry.state = 'in_progress';
            const workerPromise = handleDelivery(entry)
              .catch((err) => {
                recordFatalError(err);
              })
              .finally(() => {
                activeWorkers.delete(workerPromise);
                notifyScheduler();
              });
            activeWorkers.add(workerPromise);
          }
        }

        if (signal?.aborted && releasePromise === null) {
          startReleaseUnstarted();
        }

        const hasUnstarted =
          !signal?.aborted && !hasFatalError && batchStates.some((e) => e.state === 'unstarted');
        if (activeWorkers.size === 0 && !hasUnstarted) {
          break;
        }

        await waitForScheduler();
      }

      if (activeWorkers.size > 0) {
        await Promise.allSettled([...activeWorkers]);
      }
      if (releasePromise !== null) {
        await releasePromise;
      }
      if (hasFatalError) {
        throw fatalError;
      }
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      batchStates = [];
      clearMaintenanceTimer();
    }
  }

  try {
    let received = 0;
    let hasMore = true;

    while (
      hasMore &&
      !signal?.aborted &&
      !hasFatalError &&
      (maxMessages === undefined || received < maxMessages)
    ) {
      const pullLimit =
        maxMessages === undefined ? MAX_PULL : Math.min(MAX_PULL, maxMessages - received);
      const pullRes = await callWithRetry(() => client.pull(subscription, pullLimit), {
        abortOnSignal: true,
      });
      if (!pullRes.ok) {
        break;
      }
      const { messages, hasMore: more } = pullRes.value;
      received += messages.length;
      hasMore = more;

      if (messages.length > 0) {
        await processBatch(messages);
      }
      await flushAllAndWait();
    }

    await flushAllAndWait();
    return summary;
  } finally {
    cancelAllTimers();
  }
}
