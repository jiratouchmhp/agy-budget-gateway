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

export type Notify = (message: Message) => Promise<Outcome>;

export interface Settings {
  sender: string;
  dedupeMs: number;
  clock: () => number;
}

export interface NotifierOptions extends Partial<Settings> {
  channels?: Record<string, Channel>;
}

export interface Stats {
  sent: number;
  duplicates: number;
  failed: number;
}

/** The functions do not need the object, so each one can be passed on alone. */
export interface Notifier {
  configure: (patch: Partial<Settings>) => void;
  registerChannel: (name: string, channel: Channel) => void;
  registerTemplate: (name: string, source: string) => void;
  notify: Notify;
  stats: () => Stats;
}
