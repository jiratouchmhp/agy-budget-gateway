import { Limiter } from './limiter.ts';
import { PLANS, type PlanName } from './plans.ts';
import type { Clock } from './types.ts';

export interface Reply {
  status: number;
  headers: Record<string, string>;
}

/** Heavier endpoints cost more units. */
const COSTS: Record<string, number> = { '/export': 20, '/search': 5 };

export function createGate(plan: PlanName, clock?: Clock) {
  const limiter = new Limiter({ ...PLANS[plan], clock });
  return (client: string, path: string): Reply => {
    const result = limiter.take(client, COSTS[path] ?? 1);
    const headers = { 'x-remaining': String(result.remaining) };
    if (result.allowed) return { status: 200, headers };
    const seconds = Math.ceil(result.retryAfterMs / 1000);
    return { status: 429, headers: { ...headers, 'retry-after': String(seconds) } };
  };
}
