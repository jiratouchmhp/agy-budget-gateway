export type EntryStatus = 'pending' | 'posted' | 'void';

export interface Entry {
  id: string;
  /** Goes up by one with every change. */
  revision: number;
  status: EntryStatus;
  /** Decimal text in the main unit of the currency, for example "12.30". */
  amount: string;
  currency: string;
  updatedAt: string;
}

export interface ListOptions {
  /** Entries changed at or after this time. Not allowed together with `pageToken`. */
  since?: string;
  pageToken?: string;
  /** At most MAX_PAGE_SIZE. */
  pageSize?: number;
}

export interface Page {
  /** Oldest change first. */
  entries: Entry[];
  /** `null` on the last page. A page without entries is not always the last one. */
  nextPageToken: string | null;
}

export interface TransportReply {
  status: number;
  headers?: Record<string, string>;
  body?: any;
}

export type Transport = (path: string, body: Record<string, unknown>) => Promise<TransportReply>;

export interface ClientOptions {
  transport: Transport;
  apiKey: string;
}
