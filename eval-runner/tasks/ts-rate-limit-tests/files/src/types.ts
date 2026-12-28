export type Clock = () => number;

export interface LimiterOptions {
  limit: number;
  windowMs: number;
  clock?: Clock;
}

export interface TakeResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}
