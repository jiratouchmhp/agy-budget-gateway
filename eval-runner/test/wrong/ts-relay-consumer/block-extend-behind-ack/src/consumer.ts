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
  nackBatchBytes,
  receiptBatchBytes,
} from '../sdk/relaykit/index.ts';
import type { Delivery, NackItem } from '../sdk/relaykit/index.ts';
import { PermanentError } from './errors.ts';
import type { Clock, ConsumeOptions, Summary } from './types.ts';

const UNAVAILABLE_WAIT_MS = 1000;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

class CancelledError extends Error {
  constructor() {
    super('cancelled');
    this.name = 'CancelledError';
  }
}

type EntryPhase = 'unstarted' | 'in_progress' | 'done';

interface Entry {
  delivery: Delivery;
  receipt: string;
  leaseUntilMs: number;
  maxLeaseUntilMs: number;
  phase: EntryPhase;
  lost: boolean;
  capped: boolean;
  extendFailed: boolean;
  extendable: boolean;
  ackKind: 'processed' | 'duplicate' | null;
  nackKind: 'retried' | 'deferred' | null;
  nackDelaySeconds: number;
}

function receiptSize(receipt: string): number {
  return RECEIPT_OVERHEAD_BYTES + Buffer.byteLength(receipt, 'utf8');
}

function sleep(clock: Clock, ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new CancelledError());
  const delay = Math.max(0, ms);
  if (delay === 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clock.clearTimeout(handle);
      reject(new CancelledError());
    };
    const handle = clock.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function withRetry<T>(
  clock: Clock,
  maxAttempts: number,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      return await fn();
    } catch (error) {
      let waitMs: number | null = null;
      if (error instanceof RelayUnavailableError) {
        waitMs = UNAVAILABLE_WAIT_MS;
      } else if (error instanceof RateLimitedError) {
        waitMs = Math.max(0, error.retryAfterMs);
      } else {
        throw error;
      }
      if (attempt >= maxAttempts) {
        throw error;
      }
      await sleep(clock, waitMs, signal);
    }
  }
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out;
}

function formatErrorReason(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  return truncateUtf8(raw.length > 0 ? raw : fallback, MAX_DEAD_LETTER_REASON_BYTES);
}

function retryDelaySeconds(attempt: number, base: number, maxDelay: number): number {
  const cap = Math.min(maxDelay, MAX_NACK_DELAY_SECONDS);
  const raw = base * 2 ** Math.max(0, attempt - 1);
  return Math.max(0, Math.min(cap, Math.floor(raw)));
}

function decodePayload(bytes: Uint8Array): { ok: true; value: unknown } | { ok: false } {
  try {
    const text = utf8Decoder.decode(bytes);
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

export async function consumeMessages(options: ConsumeOptions): Promise<Summary> {
  const { client, subscription, inbox, handler, clock, signal } = options;
  const maxMessages = options.maxMessages;
  const maxAttempts = options.maxAttempts ?? 3;
  const renewBeforeMs = options.renewBeforeMs ?? 2000;
  const extendBySeconds = Math.max(
    MIN_EXTEND_SECONDS,
    Math.min(MAX_EXTEND_SECONDS, Math.trunc(options.extendBySeconds ?? 10)),
  );
  const baseRetryDelaySeconds = options.baseRetryDelaySeconds ?? 1;
  const maxRetryDelaySeconds = options.maxRetryDelaySeconds ?? 60;
  const maxRpcAttempts = Math.max(1, options.maxRpcAttempts ?? 3);
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));

  const summary: Summary = {
    processed: 0,
    duplicates: 0,
    retried: 0,
    deferred: 0,
    deadLettered: 0,
    expired: 0,
  };

  if ((maxMessages !== undefined && maxMessages <= 0) || signal?.aborted) {
    return summary;
  }

  const blockedKeys = new Set<string>();
  const blockKey = (key: string | null): void => {
    if (key !== null) blockedKeys.add(key);
  };
  const isExpired = (entry: Entry): boolean => entry.lost || clock.now() >= entry.leaseUntilMs;
  const isDue = (entry: Entry): boolean => entry.leaseUntilMs - clock.now() <= renewBeforeMs;

  let received = 0;
  let hasMore = true;

  while (hasMore && !signal?.aborted) {
    const remaining = maxMessages === undefined ? MAX_PULL : maxMessages - received;
    if (remaining <= 0) break;
    const ask = Math.min(MAX_PULL, remaining);
    let pullResult;
    try {
      pullResult = await withRetry(
        clock,
        maxRpcAttempts,
        () => client.pull(subscription, ask),
        signal,
      );
    } catch (error) {
      if (error instanceof CancelledError && signal?.aborted) {
        break;
      }
      throw error;
    }
    hasMore = pullResult.hasMore;
    received += pullResult.messages.length;

    if (pullResult.messages.length === 0) {
      continue;
    }

    const entries: Entry[] = pullResult.messages.map((delivery) => ({
      delivery,
      receipt: delivery.receipt,
      leaseUntilMs: delivery.leaseUntilMs,
      maxLeaseUntilMs: delivery.maxLeaseUntilMs,
      phase: 'unstarted',
      lost: false,
      capped: delivery.leaseUntilMs >= delivery.maxLeaseUntilMs,
      extendFailed: false,
      extendable: delivery.leaseUntilMs < delivery.maxLeaseUntilMs,
      ackKind: null,
      nackKind: null,
      nackDelaySeconds: 0,
    }));

    const pendingAcks: Entry[] = [];
    const pendingNacks: Entry[] = [];
    const fatalAbort = new AbortController();

    let closed = false;
    let stopping = false;
    let timer: unknown = null;
    let timerScheduled = false;
    let hasFatal = false;
    let fatalError: unknown = undefined;
    let flushInFlight: Promise<void> | null = null;
    let flushAgainAcks = false;
    let flushAgainNacks = false;
    let extendInFlight: Promise<void> | null = null;
    let extendAgain = false;
    let releasePromise: Promise<void> | null = null;

    const clearTimer = (): void => {
      if (timerScheduled) {
        clock.clearTimeout(timer);
        timerScheduled = false;
        timer = null;
      }
    };

    const recordFatal = (error: unknown): void => {
      if (error instanceof CancelledError) return;
      if (!hasFatal) {
        hasFatal = true;
        fatalError = error;
      }
      clearTimer();
      fatalAbort.abort();
    };

    const throwIfFatal = (): void => {
      if (hasFatal) throw fatalError;
    };

    const dropExpiredAck = (entry: Entry): void => {
      entry.lost = true;
      if (entry.ackKind === 'processed') {
        summary.expired += 1;
        blockKey(entry.delivery.orderingKey);
      }
    };

    const dropExpiredNack = (entry: Entry): void => {
      entry.lost = true;
      summary.expired += 1;
    };

    const drainAcks = async (): Promise<void> => {
      while (pendingAcks.length > 0 && !hasFatal) {
        const live: Entry[] = [];
        let bytes = 0;
        while (pendingAcks.length > 0 && live.length < MAX_ACK_BATCH) {
          const next = pendingAcks[0];
          if (isExpired(next)) {
            pendingAcks.shift();
            dropExpiredAck(next);
            continue;
          }
          const nextBytes = receiptSize(next.receipt);
          if (live.length > 0 && bytes + nextBytes > MAX_BATCH_BYTES) {
            break;
          }
          pendingAcks.shift();
          live.push(next);
          bytes += nextBytes;
        }
        if (live.length === 0) continue;
        const byReceipt = new Map(live.map((entry) => [entry.receipt, entry]));
        const receipts = live.map((entry) => entry.receipt);
        const result = await withRetry(
          clock,
          maxRpcAttempts,
          () => client.ack(subscription, receipts),
          fatalAbort.signal,
        );
        for (const item of result.items) {
          const entry = byReceipt.get(item.receipt);
          if (!entry) continue;
          if (item.status === 'acked') {
            if (entry.ackKind === 'processed') summary.processed += 1;
          } else {
            dropExpiredAck(entry);
          }
        }
      }
    };

    const drainNacks = async (): Promise<void> => {
      while (pendingNacks.length > 0 && !hasFatal) {
        if (pendingAcks.length > 0) {
          await drainAcks();
          if (hasFatal) return;
        }
        const live: Entry[] = [];
        let bytes = 0;
        while (pendingNacks.length > 0 && live.length < MAX_NACK_BATCH) {
          const next = pendingNacks[0];
          if (isExpired(next)) {
            pendingNacks.shift();
            dropExpiredNack(next);
            continue;
          }
          const nextBytes = receiptSize(next.receipt) + NACK_ITEM_EXTRA_BYTES;
          if (live.length > 0 && bytes + nextBytes > MAX_BATCH_BYTES) {
            break;
          }
          pendingNacks.shift();
          live.push(next);
          bytes += nextBytes;
        }
        if (live.length === 0) continue;
        const byReceipt = new Map(live.map((entry) => [entry.receipt, entry]));
        const items: NackItem[] = live.map((entry) => ({
          receipt: entry.receipt,
          delaySeconds: entry.nackDelaySeconds,
        }));
        const result = await withRetry(
          clock,
          maxRpcAttempts,
          () => client.nack(subscription, items),
          fatalAbort.signal,
        );
        for (const item of result.items) {
          const entry = byReceipt.get(item.receipt);
          if (!entry) continue;
          if (item.status === 'nacked') {
            if (entry.nackKind === 'retried') summary.retried += 1;
            else if (entry.nackKind === 'deferred') summary.deferred += 1;
          } else {
            dropExpiredNack(entry);
          }
        }
      }
    };

    const startFlush = (wantAcks: boolean, wantNacks: boolean): Promise<void> => {
      if (wantAcks || wantNacks) flushAgainAcks = true;
      if (wantNacks) flushAgainNacks = true;
      if (flushInFlight) return flushInFlight;
      flushInFlight = (async () => {
        try {
          while (!hasFatal && (flushAgainAcks || flushAgainNacks)) {
            const doAcks = flushAgainAcks;
            const doNacks = flushAgainNacks;
            flushAgainAcks = false;
            flushAgainNacks = false;
            if (doAcks && pendingAcks.length > 0) await drainAcks();
            if (doNacks && pendingNacks.length > 0) await drainNacks();
          }
        } catch (error) {
          recordFatal(error);
        } finally {
          flushInFlight = null;
          if (!closed && !hasFatal) schedule();
        }
      })();
      return flushInFlight;
    };

    const startExtend = (): Promise<void> => {
      extendAgain = true;
      if (extendInFlight) return extendInFlight;
      extendInFlight = (async () => {
        try {
          while (!closed && !hasFatal && extendAgain) {
            extendAgain = false;
            const attempted = new Set<Entry>();
            for (;;) {
              if (closed || hasFatal) return;
              const now = clock.now();
              const due: Entry[] = [];
              let bytes = 0;
              for (const entry of entries) {
                if (
                  attempted.has(entry) ||
                  !entry.extendable ||
                  entry.lost ||
                  entry.capped ||
                  entry.extendFailed
                ) {
                  continue;
                }
                if (now >= entry.leaseUntilMs) {
                  entry.lost = true;
                  continue;
                }
                if (entry.leaseUntilMs - now <= renewBeforeMs) {
                  const nextBytes = receiptSize(entry.receipt);
                  if (
                    due.length > 0 &&
                    (due.length >= MAX_EXTEND_BATCH || bytes + nextBytes > MAX_BATCH_BYTES)
                  ) {
                    break;
                  }
                  due.push(entry);
                  bytes += nextBytes;
                  attempted.add(entry);
                }
              }
              if (due.length === 0) break;
              const byReceipt = new Map(due.map((entry) => [entry.receipt, entry]));
              const receipts = due.map((entry) => entry.receipt);
              try {
                const result = await withRetry(
                  clock,
                  maxRpcAttempts,
                  () => client.extend(subscription, receipts, extendBySeconds),
                  fatalAbort.signal,
                );
                for (const item of result.items) {
                  const entry = byReceipt.get(item.receipt);
                  if (!entry) continue;
                  if (item.status === 'extended') {
                    const prevLease = entry.leaseUntilMs;
                    if (item.nextReceipt !== undefined) entry.receipt = item.nextReceipt;
                    if (item.leaseUntilMs !== undefined) entry.leaseUntilMs = item.leaseUntilMs;
                    entry.lost = false;
                    if (
                      entry.leaseUntilMs >= entry.maxLeaseUntilMs ||
                      entry.leaseUntilMs <= prevLease
                    ) {
                      entry.capped = true;
                    }
                  } else if (item.status === 'capped') {
                    if (item.leaseUntilMs !== undefined) entry.leaseUntilMs = item.leaseUntilMs;
                    entry.lost = false;
                    entry.capped = true;
                  } else {
                    entry.lost = true;
                  }
                }
              } catch (error) {
                if (error instanceof CancelledError) return;
                if (error instanceof RelayUnavailableError || error instanceof RateLimitedError) {
                  for (const entry of due) entry.extendFailed = true;
                  continue;
                }
                throw error;
              }
            }
          }
        } catch (error) {
          recordFatal(error);
        } finally {
          extendInFlight = null;
          if (!closed && !hasFatal) schedule();
        }
      })();
      return extendInFlight;
    };

    const runMaintenance = (): { flush?: Promise<void>; extend?: Promise<void> } => {
      if (closed || hasFatal) return {};
      const acksDue = pendingAcks.some((entry) => isExpired(entry) || isDue(entry));
      const nacksDue = pendingNacks.some((entry) => isExpired(entry) || isDue(entry));
      const now = clock.now();
      let needExtend = false;
      for (const entry of entries) {
        if (!entry.extendable || entry.lost || entry.capped || entry.extendFailed) continue;
        if (now >= entry.leaseUntilMs) {
          if (!extendInFlight) entry.lost = true;
        } else if (entry.leaseUntilMs - now <= renewBeforeMs) {
          needExtend = true;
        }
      }
      const handles: { flush?: Promise<void>; extend?: Promise<void> } = {};
      if (acksDue || nacksDue) {
        handles.flush = startFlush(acksDue || nacksDue, nacksDue);
      }
      if (needExtend) {
        handles.extend = flushInFlight ? flushInFlight.then(() => startExtend()) : startExtend();
      }
      return handles;
    };

    const schedule = (): void => {
      clearTimer();
      if (closed || hasFatal) return;
      let earliest = Number.POSITIVE_INFINITY;
      const now = clock.now();

      if (!flushInFlight) {
        for (const entry of pendingAcks) {
          earliest = Math.min(
            earliest,
            entry.lost || now >= entry.leaseUntilMs ? now : entry.leaseUntilMs - renewBeforeMs,
          );
        }
        for (const entry of pendingNacks) {
          earliest = Math.min(
            earliest,
            entry.lost || now >= entry.leaseUntilMs ? now : entry.leaseUntilMs - renewBeforeMs,
          );
        }
      }
      if (!extendInFlight) {
        for (const entry of entries) {
          if (!entry.extendable || entry.lost || entry.capped || entry.extendFailed) continue;
          if (now >= entry.leaseUntilMs) {
            entry.lost = true;
            continue;
          }
          earliest = Math.min(earliest, entry.leaseUntilMs - renewBeforeMs);
        }
      }

      if (!Number.isFinite(earliest)) return;
      const delay = Math.max(0, earliest - now);
      timerScheduled = true;
      timer = clock.setTimeout(() => {
        timerScheduled = false;
        timer = null;
        runMaintenance();
        if (!closed && !hasFatal && !timerScheduled) schedule();
      }, delay);
    };

    const waitForExtend = async (): Promise<void> => {
      while (extendInFlight) {
        await extendInFlight;
      }
    };

    const flushAcksNow = async (): Promise<void> => {
      if (pendingAcks.length > 0 || flushInFlight) {
        await startFlush(true, false);
      }
      throwIfFatal();
    };

    const flushAllNow = async (): Promise<void> => {
      if (pendingAcks.length > 0 || pendingNacks.length > 0 || flushInFlight) {
        await startFlush(true, true);
      }
      throwIfFatal();
    };

    const enqueueAck = async (entry: Entry, kind: 'processed' | 'duplicate'): Promise<void> => {
      entry.ackKind = kind;
      if (
        pendingAcks.length > 0 &&
        (pendingAcks.length >= MAX_ACK_BATCH ||
          receiptBatchBytes(pendingAcks.map((e) => e.receipt)) + receiptSize(entry.receipt) >
            MAX_BATCH_BYTES)
      ) {
        await startFlush(true, false);
        throwIfFatal();
      }
      if (isExpired(entry)) {
        dropExpiredAck(entry);
        return;
      }
      pendingAcks.push(entry);
      if (
        pendingAcks.length >= MAX_ACK_BATCH ||
        receiptBatchBytes(pendingAcks.map((e) => e.receipt)) >= MAX_BATCH_BYTES ||
        pendingAcks.some((e) => isExpired(e) || isDue(e))
      ) {
        schedule();
        await startFlush(true, false);
        throwIfFatal();
      } else {
        schedule();
      }
    };

    const enqueueNack = async (
      entry: Entry,
      kind: 'retried' | 'deferred',
      delaySeconds: number,
    ): Promise<void> => {
      entry.nackKind = kind;
      entry.nackDelaySeconds = delaySeconds;
      const itemBytes = receiptSize(entry.receipt) + NACK_ITEM_EXTRA_BYTES;
      if (
        pendingNacks.length > 0 &&
        (pendingNacks.length >= MAX_NACK_BATCH ||
          nackBatchBytes(pendingNacks) + itemBytes > MAX_BATCH_BYTES)
      ) {
        await startFlush(true, true);
        throwIfFatal();
      }
      if (isExpired(entry)) {
        dropExpiredNack(entry);
        return;
      }
      pendingNacks.push(entry);
      if (
        pendingNacks.length >= MAX_NACK_BATCH ||
        nackBatchBytes(pendingNacks) >= MAX_BATCH_BYTES ||
        pendingNacks.some((e) => isExpired(e) || isDue(e))
      ) {
        schedule();
        await startFlush(true, true);
        throwIfFatal();
      } else {
        schedule();
      }
    };

    const sendDeadLetter = async (entry: Entry, reason: string): Promise<void> => {
      await flushAcksNow();
      if (isExpired(entry)) {
        entry.lost = true;
        summary.expired += 1;
        blockKey(entry.delivery.orderingKey);
        return;
      }
      const receipt = entry.receipt;
      const result = await withRetry(
        clock,
        maxRpcAttempts,
        () => client.deadLetter(subscription, receipt, reason),
        fatalAbort.signal,
      );
      if (result.status === 'moved') {
        summary.deadLettered += 1;
      } else {
        entry.lost = true;
        summary.expired += 1;
        blockKey(entry.delivery.orderingKey);
      }
    };

    const triggerShutdown = (): void => {
      if (stopping || closed) return;
      stopping = true;
      const toRelease: Entry[] = [];
      for (const entry of entries) {
        if (entry.phase === 'unstarted') {
          entry.phase = 'done';
          entry.extendable = false;
          toRelease.push(entry);
        }
      }
      if (toRelease.length === 0) return;
      releasePromise = (async () => {
        try {
          if (extendInFlight) await waitForExtend();
          if (hasFatal) return;
          for (const entry of toRelease) {
            if (isExpired(entry)) {
              entry.lost = true;
              summary.expired += 1;
            } else {
              entry.nackKind = 'deferred';
              entry.nackDelaySeconds = 0;
              pendingNacks.push(entry);
            }
          }
          if (pendingNacks.length > 0 || pendingAcks.length > 0) {
            await startFlush(true, true);
          }
        } catch (error) {
          recordFatal(error);
        }
      })();
    };

    const onSignalAbort = (): void => {
      triggerShutdown();
    };
    if (signal) {
      signal.addEventListener('abort', onSignalAbort, { once: true });
    }

    const pickReady = (): Entry | null => {
      if (stopping || hasFatal) return null;
      const seenKeys = new Set<string>();
      const seenIds = new Set<string>();
      for (const entry of entries) {
        if (entry.phase === 'done') continue;
        const key = entry.delivery.orderingKey;
        const keyBusy = key !== null && seenKeys.has(key);
        const idBusy = seenIds.has(entry.delivery.id);
        if (key !== null) seenKeys.add(key);
        seenIds.add(entry.delivery.id);
        if (entry.phase === 'unstarted' && !keyBusy && !idBusy) {
          return entry;
        }
      }
      return null;
    };

    const processEntry = async (entry: Entry): Promise<void> => {
      try {
        throwIfFatal();
        const { delivery } = entry;

        // 1. Duplicate check.
        if (inbox.has(delivery.id)) {
          entry.extendable = false;
          if (extendInFlight) await waitForExtend();
          throwIfFatal();
          summary.duplicates += 1;
          if (!isExpired(entry)) {
            await enqueueAck(entry, 'duplicate');
          }
          return;
        }

        // 2. Expired check.
        if (isExpired(entry)) {
          if (extendInFlight) await waitForExtend();
          throwIfFatal();
        }
        if (isExpired(entry)) {
          entry.extendable = false;
          entry.lost = true;
          summary.expired += 1;
          blockKey(delivery.orderingKey);
          return;
        }

        // 3. Blocked ordering key check.
        if (delivery.orderingKey !== null && blockedKeys.has(delivery.orderingKey)) {
          entry.extendable = false;
          if (extendInFlight) await waitForExtend();
          throwIfFatal();
          if (isExpired(entry)) {
            entry.lost = true;
            summary.expired += 1;
          } else {
            await enqueueNack(entry, 'deferred', 0);
          }
          return;
        }

        // 4. Decode payload as strict UTF-8 JSON.
        const decoded = decodePayload(delivery.payload);
        if (!decoded.ok) {
          entry.extendable = false;
          if (extendInFlight) await waitForExtend();
          throwIfFatal();
          if (isExpired(entry)) {
            entry.lost = true;
            summary.expired += 1;
            blockKey(delivery.orderingKey);
          } else {
            await sendDeadLetter(entry, 'invalid payload');
          }
          return;
        }

        // 5. Run due maintenance before handler, then re-check expiry and blocked key.
        const pre = runMaintenance();
        if (pre.flush) await pre.flush;
        if (pre.extend) await pre.extend;
        if (extendInFlight) await waitForExtend();
        throwIfFatal();

        if (isExpired(entry)) {
          entry.extendable = false;
          entry.lost = true;
          summary.expired += 1;
          blockKey(delivery.orderingKey);
          return;
        }
        if (delivery.orderingKey !== null && blockedKeys.has(delivery.orderingKey)) {
          entry.extendable = false;
          await enqueueNack(entry, 'deferred', 0);
          return;
        }

        schedule();
        let succeeded = false;
        let handlerError: unknown = undefined;
        try {
          await handler({
            id: delivery.id,
            orderingKey: delivery.orderingKey,
            attempt: delivery.attempt,
            payload: decoded.value,
            attributes: { ...delivery.attributes },
          });
          succeeded = true;
        } catch (error) {
          handlerError = error;
        }

        entry.extendable = false;
        if (succeeded) {
          inbox.markProcessed(delivery.id);
        }
        if (extendInFlight) await waitForExtend();
        throwIfFatal();

        if (succeeded) {
          if (isExpired(entry)) {
            entry.lost = true;
            summary.expired += 1;
            blockKey(delivery.orderingKey);
          } else {
            await enqueueAck(entry, 'processed');
          }
        } else if (isExpired(entry)) {
          entry.lost = true;
          summary.expired += 1;
          blockKey(delivery.orderingKey);
        } else if (handlerError instanceof PermanentError) {
          await sendDeadLetter(entry, formatErrorReason(handlerError, 'permanent error'));
        } else if (delivery.attempt >= maxAttempts) {
          await sendDeadLetter(entry, formatErrorReason(handlerError, 'max attempts reached'));
        } else {
          const delaySeconds = retryDelaySeconds(
            delivery.attempt,
            baseRetryDelaySeconds,
            maxRetryDelaySeconds,
          );
          blockKey(delivery.orderingKey);
          await enqueueNack(entry, 'retried', delaySeconds);
        }
      } finally {
        entry.extendable = false;
        entry.phase = 'done';
      }
    };

    let primaryError = false;
    try {
      schedule();
      if (signal?.aborted) {
        triggerShutdown();
      } else {
        await new Promise<void>((resolve, reject) => {
          let activeWorkers = 0;
          let settled = false;

          const finishIfDone = () => {
            if (settled) return;
            if (activeWorkers === 0) {
              settled = true;
              if (hasFatal) reject(fatalError);
              else resolve();
            }
          };

          const pump = () => {
            while (!settled && !hasFatal && !stopping && activeWorkers < concurrency) {
              const next = pickReady();
              if (!next) break;
              next.phase = 'in_progress';
              activeWorkers += 1;
              processEntry(next)
                .catch((error) => {
                  recordFatal(error);
                })
                .finally(() => {
                  activeWorkers -= 1;
                  pump();
                  finishIfDone();
                });
            }
            finishIfDone();
          };

          pump();
        });
      }

      if (releasePromise) await releasePromise;
      if (extendInFlight) await waitForExtend();
      await flushAllNow();
      throwIfFatal();
    } catch (error) {
      primaryError = true;
      throw error;
    } finally {
      closed = true;
      if (signal) signal.removeEventListener('abort', onSignalAbort);
      clearTimer();
      fatalAbort.abort();
      if (releasePromise) await releasePromise;
      if (extendInFlight) await extendInFlight;
      if (flushInFlight) await flushInFlight;
      if (!primaryError && hasFatal) {
        throw fatalError;
      }
    }
  }

  return summary;
}
