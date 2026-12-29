export interface Delivery {
  id: string;
  receipt: string;
  /** Ordering key, or null for messages with no ordering constraint. */
  orderingKey: string | null;
  /** 1-based delivery count (1 on the first delivery). */
  attempt: number;
  /** Raw UTF-8 payload bytes. */
  payload: Uint8Array;
  attributes: Record<string, string>;
  /** Clock timestamp in ms when the lease expires (expired once now >= leaseUntilMs). */
  leaseUntilMs: number;
  /** Hard clock timestamp in ms beyond which the relay will not extend this lease. */
  maxLeaseUntilMs: number;
}

export interface PullResult {
  messages: Delivery[];
  /**
   * True when the relay still has more ready messages to deliver.
   * A pull may return fewer messages than requested, or even an empty list, while hasMore is true.
   */
  hasMore: boolean;
}

export type AckStatus = 'acked' | 'expired' | 'not_found';

export interface AckItemResult {
  receipt: string;
  status: AckStatus;
}

export interface AckResult {
  /** One entry per requested receipt, in no guaranteed order. Match by `receipt`. */
  items: AckItemResult[];
}

export interface NackItem {
  receipt: string;
  /** Delay before redelivery, in whole seconds (0 to MAX_NACK_DELAY_SECONDS). */
  delaySeconds: number;
}

export type NackStatus = 'nacked' | 'expired' | 'not_found';

export interface NackItemResult {
  receipt: string;
  status: NackStatus;
}

export interface NackResult {
  /** One entry per requested receipt, in no guaranteed order. Match by `receipt`. */
  items: NackItemResult[];
}

export type ExtendStatus = 'extended' | 'capped' | 'expired' | 'not_found';

export interface ExtendItemResult {
  receipt: string;
  status: ExtendStatus;
  /**
   * Present when status is 'extended'. Replaces `receipt` for all later SDK calls.
   * The old receipt stops working immediately.
   */
  nextReceipt?: string;
  /**
   * New lease deadline in ms (computed by the relay from current time, clamped to maxLeaseUntilMs,
   * and never moved earlier). Present when status is 'extended' or 'capped'.
   */
  leaseUntilMs?: number;
}

export interface ExtendResult {
  /** One entry per requested receipt, in no guaranteed order. Match by `receipt`. */
  items: ExtendItemResult[];
}

export type DeadLetterStatus = 'moved' | 'expired' | 'not_found';

export interface DeadLetterResult {
  receipt: string;
  status: DeadLetterStatus;
}

export type TransportRequest =
  | { op: 'pull'; subscription: string; maxMessages: number }
  | { op: 'ack'; subscription: string; receipts: string[] }
  | { op: 'nack'; subscription: string; items: NackItem[] }
  | { op: 'extend'; subscription: string; receipts: string[]; extendBySeconds: number }
  | { op: 'deadLetter'; subscription: string; receipt: string; reason: string };

export type TransportResponse =
  | { status: 200; body: unknown }
  | { status: 429; retryAfterMs: number; message?: string }
  | { status: 401 | 403; message?: string }
  | { status: 503; message?: string }
  | { status: number; message?: string };

export type Transport = (request: TransportRequest) => TransportResponse | Promise<TransportResponse>;
