export interface Message {
  channel: string;
  to: string;
  template: string;
  data?: Record<string, string | number>;
  /** Messages with the same key are sent once within `dedupeMs`. */
  dedupeKey?: string;
}

export interface Delivery {
  from: string;
  to: string;
  body: string;
}

export type Channel = (delivery: Delivery) => Promise<void>;

export type Outcome = 'sent' | 'duplicate';

export interface Settings {
  sender: string;
  dedupeMs: number;
  clock: () => number;
}

export interface Stats {
  sent: number;
  duplicates: number;
  failed: number;
}
