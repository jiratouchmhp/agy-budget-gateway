import type { Request } from './types.ts';

/** How much was approved in a month such as `2026-03`, for each approver. */
export function monthlyTotals(requests: Request[], month: string): Map<string, number> {
  const totals = new Map<string, number>();
  for (const request of requests) {
    if (request.status !== 'approved') continue;
    const last = request.decisions.at(-1)!;
    if (!last.at.startsWith(month)) continue;
    totals.set(last.by, (totals.get(last.by) ?? 0) + request.amount);
  }
  return totals;
}
