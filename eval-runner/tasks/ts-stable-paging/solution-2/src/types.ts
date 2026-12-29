import type { Db } from './db.ts';

export type Status = 'open' | 'paid' | 'shipped' | 'cancelled';

export type Sort = 'newest' | 'due' | 'customer' | 'work';

export interface Order {
  id: number;
  branch: string;
  customer: string;
  email: string;
  status: Status;
  /** Milliseconds since 1970. */
  placedAt: number;
  /** The day the order has to leave, like `2026-05-31`. Not every order has one. */
  dueOn: string | null;
  totalCents: number;
}

export interface User {
  id: string;
  shopId: string;
  /** Staff of a branch. People in the head office have none and see the whole shop. */
  branch?: string;
}

export interface Request {
  method: string;
  /** Path and query as they came in, still percent-encoded. */
  url: string;
  user?: User;
}

export interface Response {
  status: number;
  body: Record<string, unknown>;
}

export interface AppOptions {
  db: Db;
  /** The same on all servers. For the cursors, not used yet. */
  secret: string;
  /** Milliseconds since 1970. */
  clock?: () => number;
}
