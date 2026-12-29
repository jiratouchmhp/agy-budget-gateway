import type { RelayClient } from '../sdk/relaykit/index.ts';
import type { Inbox } from './inbox.ts';

export interface Clock {
  /** Current time in milliseconds. */
  now(): number;
  /** Schedules `callback` after `ms` milliseconds and returns a handle for `clearTimeout`. */
  setTimeout(callback: () => void, ms: number): unknown;
  /** Cancels a timer returned by `setTimeout`. */
  clearTimeout(handle: unknown): void;
}

export interface MessageEvent {
  id: string;
  orderingKey: string | null;
  attempt: number;
  payload: unknown;
  attributes: Record<string, string>;
}

export type MessageHandler = (event: MessageEvent) => void | Promise<void>;

export interface ConsumeOptions {
  client: RelayClient;
  subscription: string;
  inbox: Inbox;
  handler: MessageHandler;
  clock: Clock;
  /** Stop pulling once this many deliveries have been received. Unlimited when omitted. */
  maxMessages?: number;
  /** Maximum delivery attempts before a temporary failure is dead-lettered. Default: 3. */
  maxAttempts?: number;
  /** Renew a held lease (or flush a waiting ack/nack) once at most this many ms remain. Default: 2000. */
  renewBeforeMs?: number;
  /** Lease extension requested in whole seconds. Default: 10. */
  extendBySeconds?: number;
  /** Retry delay in whole seconds after attempt 1. Default: 1. */
  baseRetryDelaySeconds?: number;
  /** Upper bound on retry delay in whole seconds. Default: 60. */
  maxRetryDelaySeconds?: number;
  /** Total tries for a single SDK call on transient errors. Default: 3. */
  maxRpcAttempts?: number;
  /** Maximum deliveries handled at the same time within a pulled batch. Default: 1. */
  concurrency?: number;
  /** Optional signal requesting a graceful stop. */
  signal?: AbortSignal;
}

export interface Summary {
  processed: number;
  duplicates: number;
  retried: number;
  deferred: number;
  deadLettered: number;
  expired: number;
}
