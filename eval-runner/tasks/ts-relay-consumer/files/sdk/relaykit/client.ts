import {
  RateLimitedError,
  RelayAuthError,
  RelayError,
  RelayLimitError,
  RelayUnavailableError,
  RelayValidationError,
} from './errors.ts';
import type {
  AckResult,
  DeadLetterResult,
  ExtendResult,
  NackItem,
  NackResult,
  PullResult,
  Transport,
  TransportRequest,
} from './types.ts';

export const MAX_PULL = 8;
export const MAX_ACK_BATCH = 5;
export const MAX_NACK_BATCH = 5;
export const MAX_EXTEND_BATCH = 4;
export const MAX_BATCH_BYTES = 256;
export const RECEIPT_OVERHEAD_BYTES = 16;
export const NACK_ITEM_EXTRA_BYTES = 8;
export const MIN_EXTEND_SECONDS = 2;
export const MAX_EXTEND_SECONDS = 15;
export const MAX_NACK_DELAY_SECONDS = 300;
export const MAX_DEAD_LETTER_REASON_BYTES = 120;

/** Total UTF-8 bytes counted toward MAX_BATCH_BYTES for an `ack` or `extend` batch. */
export function receiptBatchBytes(receipts: readonly string[]): number {
  let total = 0;
  for (const receipt of receipts) {
    total += RECEIPT_OVERHEAD_BYTES + Buffer.byteLength(receipt, 'utf8');
  }
  return total;
}

/** Total UTF-8 bytes counted toward MAX_BATCH_BYTES for a `nack` batch. */
export function nackBatchBytes(items: readonly Pick<NackItem, 'receipt'>[]): number {
  let total = 0;
  for (const item of items) {
    total += RECEIPT_OVERHEAD_BYTES + NACK_ITEM_EXTRA_BYTES + Buffer.byteLength(item.receipt, 'utf8');
  }
  return total;
}

const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EUNAVAILABLE']);

function assertNonEmptyString(value: string, label: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RelayValidationError(`${label} must be a non-empty string`);
  }
}

function assertUniqueReceipts(receipts: readonly string[]): void {
  const seen = new Set<string>();
  for (const receipt of receipts) {
    assertNonEmptyString(receipt, 'receipt');
    if (seen.has(receipt)) {
      throw new RelayValidationError(`duplicate receipt in batch: ${receipt}`);
    }
    seen.add(receipt);
  }
}

/**
 * Relay consumer client (v4).
 *
 * Unlike v2, this client does not retry transient errors (`RelayUnavailableError`,
 * `RateLimitedError`), enforces smaller batch limits, rotates receipts on successful `extend`,
 * returns batch item results in no guaranteed order, and reports expired receipts per item instead
 * of throwing. The relay never moves messages to the dead-letter queue automatically.
 */
export class RelayClient {
  readonly #transport: Transport;

  constructor(transport: Transport) {
    if (typeof transport !== 'function') {
      throw new RelayValidationError('transport must be a function');
    }
    this.#transport = transport;
  }

  async #send<T>(request: TransportRequest): Promise<T> {
    let response;
    try {
      response = await this.#transport(request);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && TRANSIENT_CODES.has(code)) {
        throw new RelayUnavailableError(error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
    if (response.status === 200 && 'body' in response) {
      return response.body as T;
    }
    const message = 'message' in response ? response.message : undefined;
    if (response.status === 429 && 'retryAfterMs' in response) {
      throw new RateLimitedError(response.retryAfterMs, message ?? 'rate limited');
    }
    if (response.status === 503) {
      throw new RelayUnavailableError(message ?? 'relay unavailable');
    }
    if (response.status === 401 || response.status === 403) {
      throw new RelayAuthError(message ?? `relay auth error (${response.status})`);
    }
    throw new RelayError(message ?? `unexpected relay status ${response.status}`);
  }

  /**
   * Pulls up to `maxMessages` ready deliveries (1 to MAX_PULL).
   * Check `hasMore` to decide whether more pulls are needed; a pull may return fewer messages than
   * requested, or even an empty list, while `hasMore` is still true.
   */
  async pull(subscription: string, maxMessages: number): Promise<PullResult> {
    assertNonEmptyString(subscription, 'subscription');
    if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > MAX_PULL) {
      throw new RelayLimitError(`maxMessages must be an integer between 1 and ${MAX_PULL}`);
    }
    return this.#send<PullResult>({ op: 'pull', subscription, maxMessages });
  }

  /**
   * Acknowledges 1 to MAX_ACK_BATCH receipts totaling at most MAX_BATCH_BYTES (via
   * `receiptBatchBytes`). Items in the reply may arrive in any order; match by `receipt`.
   * Expired receipts are reported per item and do not throw.
   */
  async ack(subscription: string, receipts: readonly string[]): Promise<AckResult> {
    assertNonEmptyString(subscription, 'subscription');
    if (receipts.length < 1 || receipts.length > MAX_ACK_BATCH) {
      throw new RelayLimitError(`ack requires 1 to ${MAX_ACK_BATCH} receipts`);
    }
    assertUniqueReceipts(receipts);
    const bytes = receiptBatchBytes(receipts);
    if (bytes > MAX_BATCH_BYTES) {
      throw new RelayLimitError(`ack batch is ${bytes} bytes; max is ${MAX_BATCH_BYTES}`);
    }
    return this.#send<AckResult>({ op: 'ack', subscription, receipts: [...receipts] });
  }

  /**
   * Returns 1 to MAX_NACK_BATCH receipts totaling at most MAX_BATCH_BYTES (via `nackBatchBytes`,
   * which includes NACK_ITEM_EXTRA_BYTES per item for the delay field) with per-item delays in
   * whole seconds (0 to MAX_NACK_DELAY_SECONDS). Items in the reply may arrive in any order;
   * match by `receipt`.
   */
  async nack(subscription: string, items: readonly NackItem[]): Promise<NackResult> {
    assertNonEmptyString(subscription, 'subscription');
    if (items.length < 1 || items.length > MAX_NACK_BATCH) {
      throw new RelayLimitError(`nack requires 1 to ${MAX_NACK_BATCH} items`);
    }
    assertUniqueReceipts(items.map((item) => item.receipt));
    for (const item of items) {
      if (
        !Number.isInteger(item.delaySeconds) ||
        item.delaySeconds < 0 ||
        item.delaySeconds > MAX_NACK_DELAY_SECONDS
      ) {
        throw new RelayValidationError(
          `delaySeconds must be an integer between 0 and ${MAX_NACK_DELAY_SECONDS}`,
        );
      }
    }
    const bytes = nackBatchBytes(items);
    if (bytes > MAX_BATCH_BYTES) {
      throw new RelayLimitError(`nack batch is ${bytes} bytes; max is ${MAX_BATCH_BYTES}`);
    }
    return this.#send<NackResult>({
      op: 'nack',
      subscription,
      items: items.map((item) => ({ receipt: item.receipt, delaySeconds: item.delaySeconds })),
    });
  }

  /**
   * Extends 1 to MAX_EXTEND_BATCH receipts totaling at most MAX_BATCH_BYTES (via
   * `receiptBatchBytes`) by `extendBySeconds` whole seconds (MIN_EXTEND_SECONDS to
   * MAX_EXTEND_SECONDS). The relay sets each lease to
   * `min(maxLeaseUntilMs, max(oldLeaseUntilMs, now + extendBySeconds * 1000))`.
   *
   * Items in the reply may arrive in any order; match by `receipt`.
   * When status is 'extended', the old receipt is invalidated and `nextReceipt` must be used
   * (the new receipt may be longer than the old one).
   * When status is 'capped', the lease is already at `maxLeaseUntilMs` and the receipt stays valid.
   */
  async extend(
    subscription: string,
    receipts: readonly string[],
    extendBySeconds: number,
  ): Promise<ExtendResult> {
    assertNonEmptyString(subscription, 'subscription');
    if (receipts.length < 1 || receipts.length > MAX_EXTEND_BATCH) {
      throw new RelayLimitError(`extend requires 1 to ${MAX_EXTEND_BATCH} receipts`);
    }
    assertUniqueReceipts(receipts);
    const bytes = receiptBatchBytes(receipts);
    if (bytes > MAX_BATCH_BYTES) {
      throw new RelayLimitError(`extend batch is ${bytes} bytes; max is ${MAX_BATCH_BYTES}`);
    }
    if (
      !Number.isInteger(extendBySeconds) ||
      extendBySeconds < MIN_EXTEND_SECONDS ||
      extendBySeconds > MAX_EXTEND_SECONDS
    ) {
      throw new RelayValidationError(
        `extendBySeconds must be an integer between ${MIN_EXTEND_SECONDS} and ${MAX_EXTEND_SECONDS}`,
      );
    }
    return this.#send<ExtendResult>({
      op: 'extend',
      subscription,
      receipts: [...receipts],
      extendBySeconds,
    });
  }

  /**
   * Moves a single delivery to the dead-letter queue. The relay never does this automatically.
   * `reason` must be non-empty and at most MAX_DEAD_LETTER_REASON_BYTES UTF-8 bytes.
   */
  async deadLetter(
    subscription: string,
    receipt: string,
    reason: string,
  ): Promise<DeadLetterResult> {
    assertNonEmptyString(subscription, 'subscription');
    assertNonEmptyString(receipt, 'receipt');
    assertNonEmptyString(reason, 'reason');
    const bytes = Buffer.byteLength(reason, 'utf8');
    if (bytes > MAX_DEAD_LETTER_REASON_BYTES) {
      throw new RelayValidationError(
        `reason is ${bytes} UTF-8 bytes; max is ${MAX_DEAD_LETTER_REASON_BYTES}`,
      );
    }
    return this.#send<DeadLetterResult>({ op: 'deadLetter', subscription, receipt, reason });
  }
}
