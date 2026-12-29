import type { Request } from './types.ts';

/** How much was approved in a month such as `2026-03`, for each approver. */
export function monthlyTotals(requests: Request[], month: string): Map<string, number> {
  const totals = new Map<string, number>();
  for (const request of requests) {
    if (request.status !== 'approved') continue;
    const last = request.decisions.at(-1)!;
    if (!last.at.startsWith(month)) continue;
    const approver = last.for ?? last.by;
    totals.set(approver, (totals.get(approver) ?? 0) + request.amount);
  }
  return totals;
}

/** How much stand-ins closed in a month in the given approver's name. */
export function standInMonthlyTotal(requests: Request[], month: string, approver: string): number {
  let total = 0;
  for (const request of requests) {
    if (request.status !== 'approved') continue;
    const last = request.decisions.at(-1)!;
    if (!last.at.startsWith(month)) continue;
    const forPerson = last.for ?? last.by;
    if (forPerson === approver && last.by !== forPerson) {
      total += request.amount;
    }
  }
  return total;
}
